import { logger } from "@/lib/logger"
import { sharedInterestNames } from "@/lib/shared-interests"
import { refRoomBanRefusal } from "@/lib/room-ban"
import { NextRequest } from "next/server"
import { getAuthenticatedUser } from "@/lib/mobile-auth"
import { blockedEitherWay, conversationPair } from "@/lib/conversations"
import { mayShowRealName } from "@/lib/conversation-identity"
import { roomPseudonymOrNull } from "@/lib/anonymous-names"
import { anonymousCard, personCardBody, publicUserSelect } from "@/lib/public-profile"
import { roomPersonFacts } from "@/lib/room-person-facts"
import { friendOfferFor } from "@/lib/friend-offer"
import { identityForRef, nonEventRoomCard } from "@/lib/identity"
import { operatesEvent, tonightFor } from "@/lib/tonight"
import { waveStandings } from "@/lib/waves"
import { db } from "@/lib/db"
import {
  successResponse,
  unauthorizedResponse,
  notFoundResponse,
  serverErrorResponse,
} from "@/lib/api-response"
import { SYSTEM_USER_ID } from "@/lib/event-kind"
import { REACHABLE } from "@/lib/room-people"

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ userId: string }> }
) {
  try {
    const authUser = await getAuthenticatedUser(request)
    if (!authUser) {
      return unauthorizedResponse("Authentication required")
    }

    /*
     * `ref` is a room handle or a raw id (SCRUM-371). Everything below acts on
     * the real id; only the echo in `id` uses the ref, so a handle never comes
     * back as the id it stands for.
     */
    const { userId: ref } = await params
    // Banned from the room this handle came from: the chat's answer (`refRoomBanRefusal`).
    const banned = await refRoomBanRefusal(ref, authUser.userId)
    if (banned) return banned
    /*
     * Who the ref names, and whether the viewer may see who that is. A room
     * handle is answered in its own room's terms — see `IdentityScope` for the
     * staging case where a reveal at one event named somebody through the
     * pseudonym they kept at another.
     */
    /*
     * A crew's, Blend's or board post's handle is a room card, not an identity
     * (SCRUM-864): it names its person only to somebody that room admits.
     */
    const card = await nonEventRoomCard(authUser.userId, ref)
    const { userId, room, identified, askedOnly } = card
      ? { userId: card.userId, room: null, identified: false, askedOnly: false }
      : await identityForRef(authUser.userId, ref)
    // The owner of every venue day is not a person anyone can look at; its
    // "events organised" would be a count of every venue day ever made.
    if (userId === SYSTEM_USER_ID) return notFoundResponse("User not found")

    // Get the user's public profile
    const user = await db.user.findUnique({
      // A deleted, suspended or locked account is nobody to look at
      // (`REACHABLE`), and answers as an id nobody has. Without this the
      // anonymised row of a deleted one served as a profile —
      // `identityVisible: true`, a member-since date, an attendance count — to
      // anyone who kept the id.
      where: { id: userId, ...REACHABLE },
      select: publicUserSelect,
    })

    if (!user) {
      return notFoundResponse("User not found")
    }

    /*
     * The table this comment used to say did not exist has existed for a long
     * time; the check was never written. So someone you blocked could keep
     * reading your profile, which is most of what a block is for.
     *
     * 404 rather than 403: confirming the account exists tells a blocked person
     * they were blocked, and that is information the block is meant to withhold.
     */
    if (await blockedEitherWay(authUser.userId, userId)) {
      return notFoundResponse("User not found")
    }

    /*
     * Tonight's question and their answer (Flow 5 · P-A), for a card opened
     * from an event's room only: a raw id has no room, so it never carries
     * one. Only to somebody in that room now, never to its host or venue
     * owner, and the same in both branches below -- the answer sits beside
     * the pseudonym already, so naming them adds nothing to it.
     */
    const tonight = room && authUser.userId !== userId ? await tonightFor(authUser.userId, room, userId) : null
    const wave = room && authUser.userId !== userId ? await mutualWaveIn(room, authUser.userId, userId) : null

    /*
     * The room is pseudonymous, and this endpoint was how that came undone.
     *
     * Every room surface returned the real user id -- the roster, the chat
     * participant list, message authors, reactions -- because the client needs
     * it to block, report and open a message request. Any of those ids could be
     * handed straight to this route, which returned the real name and photos to
     * anyone holding a valid token. Two requests turned a whole room's
     * pseudonyms into named faces. (They carry room handles now, SCRUM-371 —
     * this gate is what stops a handle being worth more than the room says.)
     *
     * `identityForRef` is the gate: by raw id, in a conversation that names
     * them (a match counts once THEY have revealed to you: SCRUM-752), or they
     * chose to be public in a room you were in; by a room handle, only
     * what that room shows (handled above). Co-presence alone is deliberately not
     * enough -- sharing a room is what lets you send a request, not consent to
     * be identified.
     */
    const isOwnProfile = authUser.userId === userId

    // A room card, for somebody that room keeps anonymous (`anonymousCard`, lib/public-profile.ts).
    if (card || (room && !identified)) {
      const pseudonym = card ? (card.pseudonym ? card.name : null) : await roomPseudonymOrNull(room!, userId)
      const name = card ? card.name : (pseudonym ?? "Attendee")
      // A crew's, Blend's or post's card has no event: a chip, never a band (`roomPersonFacts`).
      const facts = (await roomPersonFacts(authUser.userId, room, [userId])).get(userId)!
      return successResponse({
        ...anonymousCard(ref, { name, pseudonym: pseudonym !== null }, facts),
        ...(tonight && { tonight }),
        ...(wave && { wave }),
      })
    }

    const publicProfile = {
      ...(await personCardBody(user, { id: isOwnProfile ? user.id : ref, identified, askedOnly, firstNameOnly: !!room, isOwnProfile })),
      ...(tonight && { tonight }),
      ...(wave && { wave }),
      // The interests you have in common, by name, for the outlined chips (SCRUM-858).
      ...(identified && !isOwnProfile && { sharedInterests: await sharedInterestNames(authUser.userId, user.user_interests) }),
      /*
       * What is already open between you, so a room card can say "Message" or
       * "Request sent" instead of offering a request that would be refused.
       *
       * Only when you may already see who this is. Otherwise it would be the
       * leak `identityVisible` withholds, by another field: a friend's card in
       * a room, with their `friends_see_me_in_rooms` off, reading
       * `conversationId: …` is the friend DM saying which pseudonym is them.
       */
      ...(identified && { connection: await connectionBetween(authUser.userId, userId) }),
      // The same offer, under the same rule, as `GET /profiles/:id`: only for
      // somebody else you may see, so the app needs no second read.
      ...(identified && !isOwnProfile && { friend: await friendOfferFor(authUser.userId, userId) }),
    }

    return successResponse(publicProfile)
  } catch (error) {
    logger.error("Get public profile error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to get user profile")
  }
}

/**
 * The conversation a mutual wave in this event's room opened between the two (`waveStandings`), for a card opened by
 * that room's handle: Say hi after a restart. Null without one, and always to somebody who operates the room (hosts
 * never wave or get waved at).
 */
async function mutualWaveIn(eventId: string, viewerId: string, otherId: string): Promise<{ conversationId: string } | null> {
  const standing = (await waveStandings(eventId, viewerId, [otherId])).get(otherId)
  if (!standing?.conversationId || (await operatesEvent(viewerId, eventId))) return null
  return { conversationId: standing.conversationId }
}

/**
 * The viewer's open conversation with `otherId`, and the message request
 * between them, from the viewer's side. A closed conversation is not one you
 * can open, so it reads as none.
 *
 * Their own request reads "sent" until it is accepted: a no is not told
 * (SCRUM-621), and asking again is refused either way. The other's reads
 * "received" only while it waits for an answer, and then comes first.
 *
 * `youRevealed` / `theyRevealed` are that open conversation's, exactly as
 * `GET /conversations/:id` sends them (`theyRevealed` is `mayShowRealName`,
 * so a never-pseudonymous conversation reads true), so the profile's
 * one-sided copy and the thread agree. Both false with no open conversation.
 * Only ever sent where `connection` is: to a viewer who may already see who
 * this is.
 */
async function connectionBetween(
  viewerId: string,
  otherId: string
): Promise<{ conversationId: string | null; request: "sent" | "received" | null; youRevealed: boolean; theyRevealed: boolean }> {
  if (viewerId === otherId) return { conversationId: null, request: null, youRevealed: false, theyRevealed: false }
  const [user1_id, user2_id] = conversationPair(viewerId, otherId)
  const [conversation, requests] = await Promise.all([
    db.private_conversations.findUnique({
      where: { user1_id_user2_id: { user1_id, user2_id } },
      select: {
        id: true,
        closed_at: true,
        user1_id: true,
        user2_id: true,
        user1_pseudonym: true,
        user2_pseudonym: true,
        user1_revealed: true,
        user2_revealed: true,
      },
    }),
    db.message_requests.findMany({
      where: {
        OR: [
          { sender_id: viewerId, recipient_id: otherId, status: { not: "accepted" } },
          { sender_id: otherId, recipient_id: viewerId, status: "pending" },
        ],
      },
      select: { sender_id: true },
    }),
  ])
  const open = conversation && !conversation.closed_at ? conversation : null
  return {
    conversationId: open?.id ?? null,
    request: requests.some((r) => r.sender_id === otherId) ? "received" : requests.length ? "sent" : null,
    youRevealed: open ? (open.user1_id === viewerId ? open.user1_revealed : open.user2_revealed) : false,
    theyRevealed: open ? mayShowRealName(open, otherId) : false,
  }
}

