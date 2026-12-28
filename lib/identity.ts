import type { Prisma } from "@prisma/client"

import { beganAsRequest, firstName, holdingPair, matchSelect, UNNAMED } from "./conversation-identity"
import { blockedEitherWay, conversationPair } from "./conversations"
import { db } from "./db"
import { inRoomWhere } from "./event-kind"
import { isRoomHandle, openRoomHandle, resolveUserRef } from "./room-handle"
import { ownerAdmits } from "./room-kind"

/**
 * Who may see whose real name and face.
 *
 * ## The hole this closes
 *
 * The room is pseudonymous, and every room surface returned the **real user id**
 * beside the pseudonym -- the roster, the chat participant list, every message
 * author, every reaction. The check-ins route said in a comment that "the id
 * alone discloses nothing". It disclosed everything, because
 * `GET /users/:userId` took any valid mobile token and returned the real name,
 * photos, bio and occupation behind it. Two requests turned "Cosmic Panda" into
 * a named person with a face, for the whole room at once.
 *
 * That mattered beyond the roster: the same join attributed every message in
 * the chatroom -- the ones the sentiment classifier reads, and the ones
 * `lib/trust.ts` cites as the reason peer ratings are never surfaced.
 *
 * ## Why the id went too
 *
 * The first fix was this gate, and it said the id could stay: the client passes
 * it to block, report and open a message request, and without the lookup it
 * "bought nothing". A per-event handle was left as defence in depth for later.
 *
 * Friends made it load-bearing. A friend holds your real id, so the id beside a
 * pseudonym told them which card was you — past `friends_see_me_in_rooms`, and
 * without asking this gate anything. Every room surface now sends a per-event
 * room handle for anyone but the viewer (`lib/room-handle.ts`, SCRUM-371), and
 * every endpoint that took an id takes a handle. This gate is still the one
 * that decides who sees a name; the handle only stops the id answering first.
 * `userIdFromRefIfIdentified` below keeps a handle from being worth more than
 * this gate allows on the routes whose answer turns on a friendship.
 *
 * ## The rule
 *
 * You see someone's real identity when one of these is true, and not otherwise:
 *
 * - **It is you.**
 * - **You are in a conversation that never was pseudonymous** -- an accepted
 *   message request, which already required co-presence and consent from the
 *   other side. A match's or a board post's conversation does NOT count, even
 *   once both have swapped names: a swap shows the first name and photo in
 *   that chat only, never the profile by id (identity model, owner
 *   2026-11-11). **A like alone identifies nobody, and neither does a swap.**
 * - **They chose to be public in a room you were in.** `event_check_ins.revealed`
 *   is someone opting out of the pseudonym for that event, so it would be
 *   strange to keep hiding them from the people who were there.
 * - **You are friends and they let friends recognise them in rooms**
 *   (`profiles.friends_see_me_in_rooms`, default off). Friendship alone is not
 *   a branch, and neither is a DM opened between friends — see `lib/friends.ts`.
 * - **They sent you a message request that is still pending.** The request
 *   list already shows its sender's name and photo to you (and only to you);
 *   the profile agrees with it (SCRUM-975). Never the other way round.
 *   The bio waits for the accept (`askedOnly`, A-32).
 *
 * Co-presence alone is deliberately *not* enough. Sharing a room is what lets
 * you send a request; it is not consent to be identified.
 *
 * **A block in either direction beats all four.** A swap is otherwise kept;
 * blocking (which closes the chat) is the single way to un-tell one person.
 *
 * **Asked about a room handle, the answer is in that room's terms**
 * (`IdentityScope`, `identityForRef`): revealed in *that* room, or a friend
 * who opted in — never a reveal, like or conversation from somewhere else.
 */
/**
 * The same rule, asked about many people at once.
 *
 * ## Why the plural one is the real one
 *
 * `maySeeIdentity` runs four queries. Every surface that resolves identity is a
 * **list** — the roster, the participants list, the match deck, the blocked
 * list — so a singular gate invites `list.map(maySeeIdentity)`, which is four
 * queries per person and looks completely correct in review. That is exactly
 * what `GET /users/blocked` was doing.
 *
 * So the plural version is the implementation and the singular one is a wrapper
 * over it. Two implementations of one question is the shape of the bug this
 * module exists to fix, and it would arrive here first: the singular is the one
 * everybody reaches for, so it is the one that would drift.
 *
 * Five queries regardless of how many people are asked about.
 */
export async function maySeeIdentityFor(
  viewerId: string,
  targetIds: string[],
  scope: IdentityScope = {}
): Promise<Set<string>> {
  return (await identityFor(viewerId, targetIds, scope)).visible
}

/**
 * The rule itself, and which of the visible ones only their own pending request names (`askedOnly`): those get the
 * profile without the bio until the request is accepted (owner ruling A-32).
 */
async function identityFor(
  viewerId: string,
  targetIds: string[],
  scope: IdentityScope
): Promise<{ visible: Set<string>; askedOnly: Set<string> }> {
  /*
   * In one room, only what that room shows — and in exactly the terms every
   * room surface uses, because it is the same function (`visibleInRoom`). See
   * `IdentityScope`: the open conversation is a fact about
   * a pair, not about this room, and the reveal branch narrows to this event.
   */
  if (scope.room) return { visible: await visibleInRoom(viewerId, scope.room, targetIds), askedOnly: new Set() }

  const visible = new Set<string>()
  const askedOnly = new Set<string>()
  const others = [...new Set(targetIds)].filter((id) => id !== viewerId)
  // It is always you. Added unconditionally so a caller passing only themselves
  // does no queries at all.
  if (targetIds.includes(viewerId)) visible.add(viewerId)
  if (others.length === 0) return { visible, askedOnly }

  const [conversations, revealedTo, blocks, friendsOptedIn, askedViewer] = await Promise.all([
    /*
     * Open and closed in one read, because the fold needs both and they differ
     * only by a predicate. `closed_at` overrides every positive branch — see
     * the singular version's reasoning, which this must not restate wrongly.
     */
    db.private_conversations.findMany({
      where: {
        OR: [
          { user1_id: viewerId, user2_id: { in: others } },
          { user2_id: viewerId, user1_id: { in: others } },
        ],
      },
      select: {
        user1_id: true,
        user2_id: true,
        closed_at: true,
        origin_friendship: true,
        user1_pseudonym: true,
        user2_pseudonym: true,
        user1_revealed: true,
        user2_revealed: true,
      },
    }),

    /*
     * They revealed at an event the viewer also checked into.
     *
     * Reads `event_match_preferences`, which holds one answer per person per
     * event. It used to read `event_check_ins.revealed`, where a multi-day
     * event gave one person several rows — so whether you could see someone's
     * name depended on which of their check-ins matched first.
     */
    db.event_match_preferences
      .findMany({
        where: {
          user_id: { in: others },
          revealed: true,
          // any-kind: a reveal is seen by whoever shared that room, a venue day's included.
          // At a venue day, only while the viewer is live there (`inRoomWhere`):
          // a past window is not a seat from which to watch later reveals.
          event: { check_ins: { some: { user_id: viewerId, ...inRoomWhere(viewerId) } }, NOT: hostSideOf(viewerId) },
        },
        select: { user_id: true },
      })
      .then((rows) => new Set(rows.map((r) => r.user_id))),

    /*
     * A block, in **either** direction, because the harm is symmetric: the
     * person who blocked does not want to see, and the person blocked must not
     * be seen.
     */
    db.blocked_users.findMany({
      where: {
        OR: [
          { blocker_id: viewerId, blocked_id: { in: others } },
          { blocked_id: viewerId, blocker_id: { in: others } },
        ],
      },
      select: { blocker_id: true, blocked_id: true },
    }),

    /*
     * Friends who chose to be recognisable to their friends in a room.
     *
     * Only those: being friends is not, by itself, a way to see who somebody
     * is here. Every caller of this function is a room surface or answers for
     * one, and somebody at a singles night may not want the people they know
     * to learn which card is theirs. `friends_see_me_in_rooms` is theirs to
     * turn on, and it defaults off.
     */
    db.friendships.findMany({
      where: {
        OR: [
          { user1_id: viewerId, user2_id: { in: others }, user2: { profile: { friends_see_me_in_rooms: true } } },
          { user2_id: viewerId, user1_id: { in: others }, user1: { profile: { friends_see_me_in_rooms: true } } },
        ],
      },
      select: { user1_id: true, user2_id: true },
    }),

    /*
     * They sent the viewer a message request that is still waiting. A request names its sender to its recipient by
     * design (`sender.name` and `sender.image` in the request list: "anonymous plus unsolicited is the harassment
     * shape"), so the profile says what the list already says, and offers Accept/Decline there (SCRUM-975). One way:
     * it never names the recipient to the sender. Pending only: the stricter answer (the declined list still shows a name).
     */
    db.message_requests
      .findMany({
        where: { recipient_id: viewerId, sender_id: { in: others }, status: "pending" },
        select: { sender_id: true },
      })
      .then((rows) => new Set(rows.map((r) => r.sender_id))),
  ])

  const open = new Set<string>()
  const closed = new Set<string>()
  /** A pseudonymous conversation still holding between the pair: only their own reveal names them there (SCRUM-752). */
  const holding = new Set<string>()
  for (const c of conversations) {
    const other = c.user1_id === viewerId ? c.user2_id : c.user1_id
    if (holdingPair(c)) holding.add(other)
    if (c.closed_at !== null) closed.add(other)
    /*
     * A DM two friends opened from the friends list is not "in a
     * conversation" for this purpose. If it were, the first message between
     * friends would make them recognisable to each other in every room after
     * — undoing `friends_see_me_in_rooms` for anyone who ever said hello.
     * Closed still counts as closed above: leaving beats everything.
     *
     * Nor does a pseudonymous one (a match, a board post), swapped or not: the
     * swap names them in that chat, not on their profile.
     */
    else if (beganAsRequest(c)) open.add(other)
  }
  const friendVisible = new Set(
    friendsOptedIn.map((f) => (f.user1_id === viewerId ? f.user2_id : f.user1_id))
  )

  const blocked = new Set(
    blocks.map((b) => (b.blocker_id === viewerId ? b.blocked_id : b.blocker_id))
  )

  /*
   * Blocked and closed override every positive branch, and that ordering is the
   * load-bearing part of this function rather than an implementation detail.
   *
   * Someone who was public in a shared room stays public there, so the reveal
   * branch would stay true after an unmatch. Leaving has to beat it, or "they
   * can no longer see who I am" is false — and blocking somebody you had
   * revealed to would leave them able to pull your real name and photographs
   * indefinitely, which is the one thing blocking is supposed to stop.
   */
  for (const id of others) {
    if (blocked.has(id) || closed.has(id)) continue
    // A request names its sender, except across a pseudonymous chat still holding: the profile would hand over that
    // chat's id and tie the name to its pseudonym, which only their own reveal may do (review of #873).
    const askedOpenly = askedViewer.has(id) && !holding.has(id)
    const otherwise = open.has(id) || revealedTo.has(id) || friendVisible.has(id)
    if (otherwise || askedOpenly) visible.add(id)
    if (!otherwise && askedOpenly) askedOnly.add(id)
  }
  return { visible, askedOnly }
}

export async function maySeeIdentity(
  viewerId: string,
  targetId: string,
  scope: IdentityScope = {}
): Promise<boolean> {
  /*
   * A wrapper, deliberately. The rule lives in `maySeeIdentityFor` and this
   * asks it about one person, so the two can never answer differently — which
   * they would, eventually, if both held a copy of six branches whose ordering
   * and overrides are the whole point.
   */
  return (await maySeeIdentityFor(viewerId, [targetId], scope)).has(targetId)
}


/**
 * The account behind a ref, for a route whose answer turns on a relationship
 * the room hides (SCRUM-371).
 *
 * A room handle names somebody as they appear in one room. Most routes can
 * take it at face value — a block, a report, a like answer the same whoever it
 * is. These cannot: `GET /friends/:id` answers 200 for a friend and 404 for
 * anyone else, and `POST /friends/:id/conversation` opens a friend's DM.
 * Handed every handle on a roster, either one picks out which
 * pseudonym is your friend — past the `friends_see_me_in_rooms` switch, whose
 * whole point is that they cannot.
 *
 * So a handle resolves here only for a viewer the room would let see who it
 * is. Otherwise it comes back unchanged, which no account id matches, and the
 * route answers exactly as it does for an id nobody has. A raw id is not
 * gated: whoever sends one already knows who it is, and learns nothing from a
 * room they did not use.
 */
export async function userIdFromRefIfIdentified(viewerId: string, ref: string): Promise<string> {
  const { userId, room, identified } = await identityForRef(viewerId, ref)
  if (room === null) return userId
  return identified ? userId : ref
}

/**
 * The events this person is on the host side of: their organisation runs it,
 * or owns the venue it is held at (SCRUM-887).
 *
 * The owner's ruling (2026-10-28): a host sees people only by their room
 * pseudonym, even somebody who chose to be named — that choice is for the
 * other people in the room. Organisers and venue staff check in through the
 * same button as everyone (`lib/checkin-kind.ts`), so a host at their own
 * night was "in the room" here and saw every reveal and every friend who let
 * friends recognise them. Membership now, not the check-in's `kind`, which
 * is stamped at arrival and would miss somebody who joined the organisation
 * since; and any membership, a suspended organisation's included.
 * `roomIdentity` asks the same of a room's viewers in one read.
 */
export function hostSideOf(userId: string): Prisma.eventsWhereInput {
  const member = { members: { some: { user_id: userId } } }
  return { OR: [{ organizer_org: { is: member } }, { venue: { is: { owner_org: { is: member } } } }] }
}

/**
 * Which room's terms to answer in.
 *
 * ## Why a handle is answered in its own room's terms (SCRUM-371 follow-up)
 *
 * Unscoped, this gate asks "may the viewer know who this person is, anywhere",
 * and several branches answer yes for reasons that have nothing to do with a
 * given room: a reveal at another event, a mutual like, an open conversation.
 * That is the right question for a raw id — whoever holds one already knows
 * who it is. It is the wrong one for a room handle, which names somebody *as
 * one room shows them*.
 *
 * Reproduced on staging, 2026-09-28: an attendee revealed at two events the
 * viewer also attended and stayed anonymous at a third. The third room's
 * roster showed her pseudonym; the profile opened from that card, by that
 * room's handle, asked the unscoped gate, got yes from the other two rooms,
 * and returned her name, photos and bio. The pseudonym she chose for that room
 * was linked to her by the one card that was supposed to keep it.
 *
 * So with `room`, the gate keeps only what that room itself shows, and the
 * room card and the profile it opens always agree:
 *
 * - **Revealed in this room** — the roster's own rule (`visibleInRoom`), and
 *   only for a viewer who was in it, as the roster is.
 * - **A friend who lets friends recognise them in rooms** — kept, because it is
 *   the person's own standing consent to be recognised in *any* room
 *   (`friends_see_me_in_rooms`), and the friends routes answer a handle on it.
 * - **Not** a mutual like or an open conversation: those are between the two
 *   of you, made somewhere else, and do not say the person chose to be known
 *   here. Where they matter they have their own surfaces (the conversation).
 *
 * Blocks and closed conversations still beat everything.
 */
export interface IdentityScope {
  /** The event whose room the ref came from. */
  room?: string
}

/**
 * Whom `viewerId` may recognise in this event's room — the one rule every room
 * surface uses to choose a real name and photo over the pseudonym: the roster,
 * the live arrival, the wave, the match deck and the profile a card opens
 * (through `identityForRef`, which is `maySeeIdentityFor` with a room).
 *
 * One definition, because two surfaces answering this differently is exactly
 * how a pseudonym gets linked to a person — or, the other way round, how a
 * friend who turned on "Friends can see who I am in rooms" stays a pseudonym on
 * the roster while the profile behind the same card names them. The roster used
 * to ask only the reveal and the profile asked both; this is both, for both.
 *
 * Visible when, for a viewer who was in the room:
 *
 * - **They revealed here** — "show who I am" at this event
 *   (`event_match_preferences.revealed`), or
 * - **You are friends and they let friends recognise them in rooms**
 *   (`profiles.friends_see_me_in_rooms`, theirs to turn on, default off).
 *
 * and never when there is a block either way or a closed conversation between
 * you: those beat both, as they beat everything in the unscoped gate.
 *
 * "Visible" is who they are, not which account: every room surface still sends
 * the per-room handle (`idForViewer`), whether or not the name is shown.
 */
export async function visibleInRoom(viewerId: string, eventId: string, targetIds: string[]): Promise<Set<string>> {
  const sees = await roomIdentity(eventId, [viewerId], targetIds)
  return new Set(targetIds.filter((t) => sees(viewerId, t)))
}

/**
 * `visibleInRoom` asked the other way round: which of these viewers recognise
 * `targetId` in this room. For a payload that goes to many people about one
 * person — somebody arriving on everyone's live roster — so each copy can carry
 * the name its recipient would see on the roster, without a gate per recipient.
 */
export async function recognisedInRoomBy(eventId: string, targetId: string, viewerIds: string[]): Promise<Set<string>> {
  const viewers = [...new Set(viewerIds)]
  /*
   * Who could recognise the arriver at all is the arriver's own doing: everyone,
   * if they revealed in this room, otherwise only the friends of theirs they let
   * see them. Read from the arriver's side (one reveal row, their friendships),
   * so the full rule below is asked of those few, not of every listener with
   * five `IN (all listeners)` lists on every arrival.
   */
  const optedIn = { select: { profile: { select: { friends_see_me_in_rooms: true } } } }
  const [revealed, friendships] = await Promise.all([
    db.event_match_preferences.findMany({ where: { event_id: eventId, revealed: true, user_id: { in: [targetId] } }, select: { user_id: true } }),
    db.friendships.findMany({
      where: { OR: [{ user1_id: targetId }, { user2_id: targetId }] },
      select: { user1_id: true, user2_id: true, user1: optedIn, user2: optedIn },
    }),
  ])
  const couldRecognise = new Set(
    revealed.length > 0
      ? viewers
      : friendships.flatMap((f) => {
          const [mine, friend] = f.user1_id === targetId ? [f.user1, f.user2_id] : f.user2_id === targetId ? [f.user2, f.user1_id] : [null, null]
          return mine?.profile?.friends_see_me_in_rooms && friend ? [friend] : []
        })
  )
  const candidates = viewers.filter((v) => v !== targetId && couldRecognise.has(v))
  const sees = await roomIdentity(eventId, candidates, [targetId])
  return new Set(viewers.filter((v) => v === targetId || (couldRecognise.has(v) && sees(v, targetId))))
}

/**
 * The room rule over every (viewer, target) pair of two lists, in six reads
 * however long either list is. Both public forms above are this with one side
 * fixed, so they cannot disagree.
 *
 * The reads fetch the cross product and the fold keeps only what each pair
 * needs, keyed by pair; a friendship row is read with both people's switches
 * so the direction — the *target's* consent — is decided here, not by which
 * `OR` branch happened to match.
 */
async function roomIdentity(
  eventId: string,
  viewerIds: string[],
  targetIds: string[]
): Promise<(viewer: string, target: string) => boolean> {
  const viewers = [...new Set(viewerIds)]
  const targets = [...new Set(targetIds)]
  const self = (v: string, t: string) => v === t
  // Nobody but yourself asked about (or nobody at all): no reads.
  if (targets.every((t) => viewers.every((v) => v === t))) return self

  const V = { in: viewers }
  const T = { in: targets }
  const optedIn = { select: { profile: { select: { friends_see_me_in_rooms: true } } } }

  const [hosts, present, revealed, blocks, closed, friendships] = await Promise.all([
    // The host side of this room is never in it for identity (`hostSideOf`).
    db.organisation_members
      .findMany({
        where: {
          user_id: V,
          // any-kind: the room's own event, a venue day's included -- its owner is the host side there too.
          org: { OR: [{ events: { some: { id: eventId } } }, { venues: { some: { events: { some: { id: eventId } } } } }] },
        },
        select: { user_id: true },
      })
      .then((rows) => new Set(rows.map((r) => r.user_id))),
    /*
     * Only a viewer who was in the room. The roster refuses anybody without a
     * check-in, and a handle can reach people who never had one (the interest
     * counter room hands them out), so this refuses them too.
     */
    db.event_check_ins
      // `inRoomWhere`: at a venue day, a viewer is in the room only while live.
      .findMany({ where: { event_id: eventId, user_id: { in: viewers }, ...inRoomWhere() }, select: { user_id: true } })
      .then((rows) => new Set(rows.map((r) => r.user_id))),
    // "Show who I am" in this event — one row per person per event.
    db.event_match_preferences
      .findMany({ where: { event_id: eventId, revealed: true, user_id: { in: targets } }, select: { user_id: true } })
      .then((rows) => new Set(rows.map((r) => r.user_id))),
    // Either direction: the one who blocked does not want to see, and the one
    // blocked must not be seen.
    db.blocked_users.findMany({
      where: { OR: [{ blocker_id: V, blocked_id: T }, { blocker_id: T, blocked_id: V }] },
      select: { blocker_id: true, blocked_id: true },
    }),
    // Leaving beats every positive branch, as it does unscoped. An open
    // conversation is not a branch here: it is between the two of you, and says
    // nothing about who you are in this room.
    db.private_conversations.findMany({
      where: { closed_at: { not: null }, OR: [{ user1_id: V, user2_id: T }, { user1_id: T, user2_id: V }] },
      select: { user1_id: true, user2_id: true },
    }),
    db.friendships.findMany({
      where: { OR: [{ user1_id: V, user2_id: T }, { user1_id: T, user2_id: V }] },
      select: { user1_id: true, user2_id: true, user1: optedIn, user2: optedIn },
    }),
  ])

  const pair = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`)
  const apart = new Set([
    ...blocks.map((b) => pair(b.blocker_id, b.blocked_id)),
    ...closed.map((c) => pair(c.user1_id, c.user2_id)),
  ])
  // Directed: viewer→target only when the TARGET turned the switch on.
  const friendSees = new Set<string>()
  for (const f of friendships) {
    if (f.user2.profile?.friends_see_me_in_rooms) friendSees.add(`${f.user1_id}>${f.user2_id}`)
    if (f.user1.profile?.friends_see_me_in_rooms) friendSees.add(`${f.user2_id}>${f.user1_id}`)
  }

  return (viewer, target) => {
    if (viewer === target) return true
    if (!present.has(viewer) || hosts.has(viewer) || apart.has(pair(viewer, target))) return false
    return revealed.has(target) || friendSees.has(`${viewer}>${target}`)
  }
}

/**
 * The account behind a ref, and whether the viewer may see who it is — in the
 * terms of the room the ref came from.
 *
 * - A raw id: the unscoped gate, unchanged.
 * - A room handle: the gate scoped to that handle's room (`IdentityScope`).
 * - A handle that does not verify: treated as the raw id it is not, so it is
 *   answered as an id nobody has.
 *
 * `room` is null for a raw id, so a route can tell "not identified, and this
 * is a room card" from "not identified, by id".
 */
export async function identityForRef(
  viewerId: string,
  ref: string
): Promise<{ userId: string; room: string | null; identified: boolean; askedOnly: boolean }> {
  const { userId, eventId: room } = resolveUserRef(ref) ?? { userId: ref, eventId: null }
  if (userId === viewerId) return { userId, room, identified: true, askedOnly: false }
  const { visible, askedOnly } = await identityFor(viewerId, [userId], room ? { room } : {})
  if (visible.has(userId)) {
    // Named by their request alone: no bio yet (A-32). A friend who also asked is still a friend (below).
    const onlyAsked = askedOnly.has(userId) && !(await isFriendUnblocked(viewerId, userId))
    return { userId, room, identified: true, askedOnly: onlyAsked }
  }
  /*
   * A friend, asked about by their real id: the friends surface's answer, so
   * one person is one page (SCRUM-863). `maySeeIdentityFor` is a room gate --
   * friendship counts there only with `friends_see_me_in_rooms` -- and stays
   * one. A raw id is not from a room (every room surface sends a handle), and
   * `GET /friends/:id` already returns these fields to this viewer, so this
   * names nobody the friends list does not. A block either way still beats it.
   */
  if (room !== null || isRoomHandle(ref)) return { userId, room, identified: false, askedOnly: false }
  return { userId, room, identified: await isFriendUnblocked(viewerId, userId), askedOnly: false }
}

async function isFriendUnblocked(viewerId: string, otherId: string): Promise<boolean> {
  const [user1_id, user2_id] = conversationPair(viewerId, otherId)
  const [friendship, conversation] = await Promise.all([
    db.friendships.findUnique({ where: { user1_id_user2_id: { user1_id, user2_id } }, select: { id: true } }),
    db.private_conversations.findUnique({ where: { user1_id_user2_id: { user1_id, user2_id } }, select: matchSelect }),
  ])
  /*
   * Not while the pair's open conversation still holds a pseudonym for either
   * of them: this card would tie that DM's "Heron" to the friend's name. The
   * friends page withholds the DM there for the same reason (`holdingPair`).
   */
  if (!friendship || holdingPair(conversation)) return false
  return !(await blockedEitherWay(viewerId, otherId))
}

/**
 * A crew's, Blend's or board post's handle, answered as that room's card
 * (SCRUM-864): the person it names and the name that room gives them
 * (`namesInRoom`: a crew's first name, a Blend's or a post's pseudonym).
 *
 * Only for a viewer that room's door lets in now and who still holds a seat in
 * it, and only for somebody it lets in and who holds one too -- a handle
 * outlives the membership it was minted for, and a person who left or was
 * banned must not stay nameable by it. Null for anything else (an
 * event's handle, a raw id, a forged or direct-conversation handle, a closed
 * door), which the caller answers as it always has. The card is a room card,
 * not an identity: no photos, bio or interests, and a block still beats it.
 */
export async function nonEventRoomCard(
  viewerId: string,
  ref: string
): Promise<{ userId: string; name: string; pseudonym: boolean } | null> {
  const opened = openRoomHandle(ref)
  if (!opened || typeof opened.scope === "string" || opened.scope.kind === "dm") return null
  const { kind, groupId } = opened.scope
  if (opened.userId === viewerId) return null
  const admitted = await ownerAdmits(groupId, [viewerId, opened.userId])
  if (!admitted?.has(viewerId) || !admitted.has(opened.userId)) return null
  /*
   * And a standing seat in the room itself, for both: the owner's door says who
   * the crew, the Blend or the post still admits, not who has been banned from
   * or has left this room, and a handle outlives either. Muted is still a
   * seat (it reads); `banned` and `left` are the stranger's 404.
   */
  const seated = await db.chat_group_members.count({
    where: { chat_group_id: groupId, user_id: { in: [viewerId, opened.userId] }, status: { notIn: ["banned", "left"] } },
  })
  if (seated < 2) return null
  const name = (await namesInRoom({ id: groupId, kind }, [opened.userId])).get(opened.userId)
  // A crew's room names people by first name; every other kind here by a pseudonym.
  return name ? { userId: opened.userId, name, pseudonym: kind !== "crew" } : null
}

/**
 * An account a crew's room names and pictures: not deleted, and not locked as
 * known to be under 18. A suspended one is. `NOT … is`, as in `REACHABLE`
 * (lib/room-people.ts), so a missing profile row reads as no lock.
 */
const NAMED_IN_CREW = {
  deletedAt: null,
  NOT: { profile: { is: { under_18_since: { not: null } } } },
} satisfies Prisma.UserWhereInput

/**
 * The name each of these people goes by in a room, for every surface that
 * prints one there — the history, the live message, typing, the roster, the
 * reply push — so they cannot disagree (plan v2 §6/§7).
 *
 * - **A crew's room: their first name.** Crew members are there because a
 *   friend invited them and they accepted, which is the friend-surface rule
 *   (2026-09-27): both said yes, so real names. The first name only, never the
 *   full one (SCRUM-493: a full name reaching a room was a defect).
 * - **A Blend's room: tonight's pseudonym** — the one each person carries in
 *   the event's own room. A reveal in the Blend shows on its people list
 *   (`blendsOf`, lib/crews/blends.ts), never in the chat.
 * - **Every other room: the pseudonym on their member row in it**, as before —
 *   an event's, a venue day's, a board post's. Nobody is named in those here;
 *   who may be recognised there is `visibleInRoom`'s question, asked by the
 *   roster and the deck, not by the chat.
 *
 * People with no name to give (no row; in a crew's room, not `NAMED_IN_CREW`)
 * fall back to "Attendee" in a pseudonymous room and "Someone" in a crew's,
 * never to anything identifying.
 */
export async function namesInRoom(
  room: { id: string; kind: "event" | "crew" | "blend" | "board_post" },
  userIds: readonly string[]
): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)]
  if (ids.length === 0) return new Map()
  if (room.kind === "crew") {
    const people = await db.user.findMany({
      where: { id: { in: ids }, ...NAMED_IN_CREW },
      select: { id: true, name: true, profile: { select: { name: true } } },
    })
    const named = new Map(people.map((p) => [p.id, firstName(p.profile?.name || p.name || UNNAMED)]))
    return new Map(ids.map((id) => [id, named.get(id) ?? UNNAMED]))
  }
  // A Blend's people go by their names in the event's room; anything else by its own rows.
  const eventId =
    room.kind === "blend"
      ? (await db.chat_groups.findUnique({ where: { id: room.id }, select: { blend: { select: { occurrence: { select: { event_id: true } } } } } }))
          ?.blend?.occurrence.event_id
      : undefined
  if (room.kind === "blend" && !eventId) return new Map(ids.map((id) => [id, "Attendee"]))
  const rows = await db.chat_group_members.findMany({
    where: { ...(eventId ? { chat_group: { event_id: eventId } } : { chat_group_id: room.id }), user_id: { in: ids } },
    select: { user_id: true, anonymous_name: true },
  })
  const named = new Map(rows.map((r) => [r.user_id, r.anonymous_name || "Attendee"]))
  return new Map(ids.map((id) => [id, named.get(id) ?? "Attendee"]))
}

/**
 * Each of these people's photo in a crew's room (SCRUM-812): the main photo
 * on their account, for a room that already names them by first name. Not for
 * a member who chose "keep me anonymous" in this crew, nor for an account the
 * room does not name (`NAMED_IN_CREW`), and never for any other
 * kind of room -- a Blend's or a board post's people go by a pseudonym and a
 * creature, so a face there would undo it. People without a photo are absent.
 */
export async function crewMemberImages(
  room: { id: string; kind: "event" | "crew" | "blend" | "board_post" },
  userIds: readonly string[]
): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)]
  if (room.kind !== "crew" || ids.length === 0) return new Map()
  const rows = await db.chat_groups.findUnique({
    where: { id: room.id },
    select: {
      crew: {
        select: {
          members: {
            where: { user_id: { in: ids }, keep_me_anonymous: false, user: { ...NAMED_IN_CREW, image: { not: null } } },
            select: { user_id: true, user: { select: { image: true } } },
          },
        },
      },
    },
  })
  return new Map((rows?.crew?.members ?? []).flatMap((m) => (m.user.image ? [[m.user_id, m.user.image] as const] : [])))
}
