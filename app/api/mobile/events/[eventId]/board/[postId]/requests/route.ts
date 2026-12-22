import { logger } from "@/lib/logger"
import { NextRequest } from "next/server"
import { z } from "zod"

import { ALREADY_ASKED, boardRefusal, lobbyState, lobbyStateRefusal } from "@/lib/board"
import { asTheAskerSees, boardWriteDenial, checkBoardText } from "@/lib/board-access"
import { lockPair, pairIsLinked } from "@/lib/friends"
import { hiddenInRooms, knownToEachOther, REACHABLE } from "@/lib/room-people"
import { blockCounterparties, closedPairKeys, keptApartFrom } from "@/lib/conversations"
import { BOARD } from "@/lib/constants"
import { hidesTickets } from "@/lib/lobby"
import { db } from "@/lib/db"
import { attendeeEventAccess, eventAccessResponse } from "@/lib/event-access"
import { getAuthenticatedUser } from "@/lib/mobile-auth"
import { notifyBoardRequest } from "@/lib/push-notifications"
import { rateLimit, userLimit } from "@/lib/rate-limit"
import {
  successResponse,
  errorResponse,
  validationErrorResponse,
  unauthorizedResponse,
  notFoundResponse,
  conflictResponse,
  serverErrorResponse,
} from "@/lib/api-response"
import { isUuid, readOptionalJson } from "@/lib/api-input"

interface RouteParams {
  params: Promise<{ eventId: string; postId: string }>
}

/**
 * Asking somebody who posted whether you can come with them.
 *
 * ## Why there is no cold-request route
 *
 * A request is filed against a post, and `board_requests.post_id` is required.
 * That is the whole of the "you cannot cold-request a person who has not
 * posted" rule — it is structural rather than a check, so there is no path
 * that forgets it and no branch to test. Somebody who has not put themselves
 * forward cannot be asked at all.
 */

const requestSchema = z.object({
  /**
   * Optional. "Can I join?" needs no essay, and requiring one would make the
   * ask heavier than the thing being asked for.
   */
  message: z.string().trim().max(BOARD.MAX_REQUEST_LENGTH).optional(),
  /**
   * The app showed "If they say yes, you'll both see each other's first name
   * and photo" before this was sent. Only then may the accept open the chat
   * already swapped (identity model): an older app sends nothing, and its asks
   * open unswapped.
   */
  namesOnAccept: z.literal(true).optional(),
})

// POST /api/mobile/events/[eventId]/board/[postId]/requests
export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const user = await getAuthenticatedUser(request)
    if (!user) return unauthorizedResponse("Authentication required")

    const limited = await rateLimit(request, userLimit("write", "board-request", user.userId))
    if (limited) return limited

    const { eventId, postId } = await params
    if (!isUuid(eventId)) return errorResponse("Invalid event ID format", 400)
    if (!isUuid(postId)) return errorResponse("Invalid post ID format", 400)

    const validation = requestSchema.safeParse(await readOptionalJson(request))
    if (!validation.success) return validationErrorResponse(validation.error)
    const { message, namesOnAccept } = validation.data

    /*
     * Asking ends at doors, with posting: the Lobby is read-only from then (SCRUM-1026).
     *
     * An accepted request opens a conversation, so a request answered after the
     * event started would open one on the strength of an intent that has
     * already been overtaken by whether they actually turned up.
     */
    const denied = await attendeeEventAccess(user.userId, eventId, "participate")
    if (denied) return eventAccessResponse(denied)
    const event = await db.events.findUnique({
      where: { id: eventId, deleted_at: null },
      select: { id: true, start_time: true, end_time: true, kind: true, ticketing_mode: true },
    })
    if (!event) return notFoundResponse("Event not found")
    const state = lobbyState(event)
    if (state !== "open") {
      const refusal = lobbyStateRefusal(state)
      return errorResponse(refusal.message, 403, undefined, refusal.reasonCode)
    }

    const post = await db.board_posts.findFirst({
      // An author who cannot be reached (`REACHABLE`) has no post to ask.
      where: { id: postId, event_id: eventId, deleted_at: null, author: REACHABLE },
      select: { id: true, author_id: true, kind: true, sub_kind: true, spaces_left: true },
    })
    // A ticket post on a native-ticket event is not in anybody's Lobby (owner decision 5).
    if (!post || (post.sub_kind === "ticket" && hidesTickets(event))) return notFoundResponse("That post is no longer in the Lobby")

    if (post.author_id === user.userId) {
      return errorResponse("That is your own post", 400)
    }

    /*
     * Whoever's post the asker's Lobby hides (`hiddenInRooms`): a block either
     * way, somebody they reported, a friend (the owner's rule, D19). Not a closed
     * pair: that ask is answered as a stranger's is, and silenced below (H1/H4). Someone you blocked must not be able to reach you either, and a
     * board request is a message to a stranger with a name attached at the
     * other end.
     *
     * The refusal is deliberately the same sentence as a deleted post: the post
     * is not in their Lobby, and telling the asker why tells them a fact about
     * somebody else's decision, which is the one thing a block should not leak.
     */
    // A block or a friendship refuses whatever else holds; a closed pair alone does not.
    const [blocked, friend, hidden, closed] = await Promise.all([
      blockCounterparties(user.userId),
      knownToEachOther(user.userId, post.author_id),
      hiddenInRooms(user.userId),
      closedPairKeys(user.userId),
    ])
    if (blocked.includes(post.author_id) || friend || (hidden.has(post.author_id) && !closed.has(post.author_id))) {
      return notFoundResponse("That post is no longer in the Lobby")
    }

    // A chat post asks nothing of anybody, so there is nothing to ask to join.
    if (post.kind === "chat") return errorResponse("A chat post doesn’t take requests", 422)
    // The board already shows it full; an ask on it could only be refused.
    if (post.spaces_left === 0) return conflictResponse("That offer is full")

    const denial = await boardWriteDenial(eventId, user.userId)
    if (denial) {
      const { message, reasonCode } = boardRefusal(denial, "write")
      return errorResponse(message, 403, undefined, reasonCode)
    }

    /*
     * One ask per post, ever — whatever became of it.
     *
     * Refusing a re-ask only after a decline was a delivery of the decline:
     * the one answer a second ask can be refused after is a no, so "you cannot
     * ask again" told the asker what the other person decided. And refusing it
     * after a decline but not after a withdrawal fails the same way one step
     * later — a declined ask can be withdrawn, and the refusal on re-asking it
     * would differ from a plain withdrawal's. So every earlier ask, pending,
     * declined, withdrawn or accepted, answers with the same sentence the
     * pending race below does.
     */
    const asked = await db.board_requests.findFirst({
      where: { post_id: postId, from_user_id: user.userId },
      select: { id: true },
    })
    if (asked) return conflictResponse(ALREADY_ASKED)

    /*
     * The message is read by one person the sender chose — riskier than a
     * post, not less — so it gets the post's checks (SCRUM-301). A request has
     * nowhere to be hidden later, so there is no second look on a timeout.
     */
    if (message) {
      const verdict = await checkBoardText(message)
      if (verdict.refusal) return errorResponse(verdict.refusal, 422)
    }

    /*
     * Decided HERE, at ask time, not at accept time.
     *
     * Between people who already have a link (`pairIsLinked`: a friendship, any
     * conversation open or closed, any friend request, a report) an accepted ask could only
     * either open a second DM beside the one they have, or answer with a
     * conversation that ties the board's pseudonym to the name the other thread
     * shows — and a refusal at accept time (a closed pair's 409) tells the author
     * that somebody they know asked. So the ask is recorded as declined and
     * silenced: to the asker it is pending until it lapses, exactly what a silent
     * decline looks like (`asTheAskerSees`); to the author it does not exist — no
     * push, not in their lists, not answerable. Under the pair's lock, as every
     * other writer of the pair's standing. So is an ask from somebody the author
     * reported (`keptApartFrom`, SCRUM-1476): the author's lists hide it, so a
     * push about it would name what they cannot open, and the asker is told nothing.
     * The link counts a report too; this read is also the one that sees a block made
     * while the text above was being checked.
     */
    const authorReportedAsker = (await keptApartFrom(user.userId)).includes(post.author_id)
    let created
    let silenced = false
    try {
      created = await db.$transaction(async (tx) => {
        await lockPair(tx, user.userId, post.author_id)
        silenced = authorReportedAsker || (await pairIsLinked(tx, user.userId, post.author_id))
        const now = new Date()
        // board-visibility: a write, not a read: this is where an ask is silenced.
        return tx.board_requests.create({
          data: {
            event_id: eventId,
            post_id: postId,
            from_user_id: user.userId,
            to_user_id: post.author_id,
            ...(message && { message }),
            ...(namesOnAccept && { names_on_accept: true }),
            ...(silenced && { status: "declined" as const, decided_at: now, silenced_at: now }),
          },
          select: { id: true, status: true, decided_at: true, asker_withdrawn_at: true, created_at: true },
        })
      })
    } catch (error) {
      /*
       * The unique `(post_id, from_user_id)`, doing its job: one ask per post,
       * ever. The read above answers the ordinary re-ask; this answers the one
       * that raced it — a double tap on a slow connection, which is the
       * ordinary way a client retry happens rather than the exceptional one.
       */
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        (error as { code?: string }).code === "P2002"
      ) {
        return conflictResponse(ALREADY_ASKED)
      }
      throw error
    }

    // Fire and forget: a push that fails must not fail the ask. None at all for a
    // silenced one: the author is never told.
    if (!silenced) {
      notifyBoardRequest(post.author_id, eventId, created.id).catch((error) =>
        logger.warn("Board request notification failed", {
          requestId: created.id,
          error: String(error),
        })
      )
    }

    // As the asker sees it: a silent decline is pending.
    const seen = asTheAskerSees(created)
    return successResponse(
      { id: created.id, status: seen.status, createdAt: created.created_at },
      201
    )
  } catch (error) {
    logger.error("Board request error", {
      error: error instanceof Error ? error.message : String(error),
    })
    return serverErrorResponse("Failed to send the request")
  }
}
