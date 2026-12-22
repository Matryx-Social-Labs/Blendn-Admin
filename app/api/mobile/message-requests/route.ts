import { logger } from "@/lib/logger"
import { refRoomBanRefusal } from "@/lib/room-ban"
import { NextRequest } from "next/server"
import { lobbyMetInFor, metInFor, metInRoomSelect, metInSelect } from "@/lib/met-in"
import { lobbyMeeting } from "@/lib/lobby-meeting"
import { z } from "zod"
import { randomUUID } from "crypto"
import { haveSharedAnEvent } from "@/lib/conversations"
import { identityForRef } from "@/lib/identity"
import { resolveUserRef, userIdFromRef } from "@/lib/room-handle"
import { knownToEachOther, LISTED_IN_ROSTER, REACHABLE } from "@/lib/room-people"
import { db } from "@/lib/db"
import { getAuthenticatedUser } from "@/lib/mobile-auth"
import { messagingRefusalResponse, participationRefusal } from "@/lib/event-access"
import { rateLimit, userLimit } from "@/lib/rate-limit"
import { countSilentRequest, requestSenderRefusal } from "@/lib/message-request-caps"
import { sendPushNotification } from "@/lib/push-notifications"
import {
  successResponse,
  unauthorizedResponse,
  validationErrorResponse,
  errorResponse,
  notFoundResponse,
  conflictResponse,
  serverErrorResponse,
} from "@/lib/api-response"
import { readJson } from "@/lib/api-input"
import { preSaveCheck } from "@/lib/moderation"
import { boundedInt } from "@/lib/pagination"
import { screenUserText, textNotAllowedResponse } from "@/lib/moderation/user-text"

const createRequestSchema = z.object({
  // User ids are cuid, not uuid — do not tighten this to z.string().uuid().
  recipientId: z.string().min(1),
  /*
   * Required, not optional.
   *
   * A request with no message is indistinguishable from a like with a reveal
   * stapled to it -- and the two are now separate actions with separate
   * meanings. A like says "I would talk to you", privately and symmetrically. A
   * request says "here is who I am and why", which is worth the asymmetry only
   * if the "why" is actually there.
   *
   * It also makes the recipient's decision possible. "Someone wants to connect"
   * is a coin flip; "we both work in design and I liked your take on X" is
   * something you can answer.
   *
   * Trimmed before the length check, so whitespace is not a message.
   */
  message: z.string().trim().min(1).max(500),
})

// POST: Create a message request
export async function POST(request: NextRequest) {
  try {
    const authUser = await getAuthenticatedUser(request)
    if (!authUser) {
      return unauthorizedResponse("Invalid or expired token")
    }

    const limited =
      (await rateLimit(request, userLimit("write", "message-request", authUser.userId))) ??
      (await rateLimit(request, userLimit("requestDay", "message-request-day", authUser.userId)))
    if (limited) return limited

    // Known to be under 18, or not onboarded with no adult age on file: may not take part (SCRUM-331, SCRUM-1169).
    const unfinished = await participationRefusal(authUser.userId)
    if (unfinished) return messagingRefusalResponse(unfinished)

    // The sender's own caps (new account, unanswered), before anything about the recipient is read.
    const capped = await requestSenderRefusal(request, authUser.userId)
    if (capped) return capped

    const body = await readJson(request)
    const parsed = createRequestSchema.safeParse(body)
    if (!parsed.success) {
      return validationErrorResponse(parsed.error)
    }

    // A room handle or a raw id (SCRUM-371). `ref` is what the response
    // echoes, so a handle never comes back as the real id behind it.
    const { recipientId: ref, message } = parsed.data
    // The first thing a stranger reads from them, screened before it is stored or pushed (App Store 1.2).
    const refusedText = screenUserText(authUser.userId, "message_request", { message })
    if (refusedText) return textNotAllowedResponse(refusedText.field, "That message can’t be sent.")
    /*
     * The one channel the recipient never opted into (API M1). Contact details
     * too, as a room message refuses them (`preSaveCheck`; no model, as for a DM): refused here,
     * before a row, a push or a socket event exists. It does not depend on the
     * recipient, so it says nothing about who they are.
     */
    // Shaped as the screen above answers (`TEXT_NOT_ALLOWED`), so the app shows the sentence rather than a generic failure.
    if (preSaveCheck(message).hide) {
      return textNotAllowedResponse("message", "That message can’t be sent. Take out contact details and offensive language, and try again.")
    }
    // A Lobby room's handle names somebody only while that room seats you both (`lobbyMeeting`); refused, it is nobody.
    const lobby = await lobbyMeeting(ref, authUser.userId)
    if (lobby && "refused" in lobby) return notFoundResponse("User not found")
    const recipientId = lobby ? lobby.recipientId : userIdFromRef(ref)
    // Banned from the room this handle came from: the chat's answer (`refRoomBanRefusal`).
    const banned = await refRoomBanRefusal(ref, authUser.userId)
    if (banned) return banned

    // Cannot send request to yourself
    if (recipientId === authUser.userId) {
      return errorResponse("Cannot send a message request to yourself")
    }

    /*
     * Someone who exists, and is listed: "Show online status" off is off the roster, and a chat message hands out the
     * poster's room handle, so a handle alone must not reach them. The same answer as an id nobody has, by handle or by
     * id (SCRUM-904, owner row A-2, decided by lean 2026-10-31; the likes route's rule, SCRUM-669).
     */
    const recipient = await db.user.findFirst({
      where: { id: recipientId, ...LISTED_IN_ROSTER, ...REACHABLE },
      select: { id: true, name: true },
    })

    if (!recipient) {
      return notFoundResponse("User not found")
    }

    // Check if either user has blocked the other
    const blockExists = await db.blocked_users.findFirst({
      where: {
        OR: [
          { blocker_id: authUser.userId, blocked_id: recipientId },
          { blocker_id: recipientId, blocked_id: authUser.userId },
        ],
      },
      select: { blocker_id: true },
    })

    if (blockExists) {
      // Return generic not-found to avoid leaking block status to the sender
      return notFoundResponse("User not found")
    }

    /*
     * You have to have been in the room.
     *
     * There was no such check: any authenticated caller could send a request to
     * any user id they could guess or scrape, which turns the product from "talk
     * to people you met" into a directory of strangers — and makes every other
     * privacy measure here decorative.
     *
     * "Ever", not "right now", deliberately. See `haveSharedAnEvent`.
     */
    // The same answer as an id nobody has: a raw id must not say whether its owner was at one of your events (SCRUM-1050).
    // A Lobby room that seats you both stands in for a shared check-in (`lobbyMeeting`).
    if (!lobby && !(await haveSharedAnEvent(authUser.userId, recipientId))) {
      return notFoundResponse("User not found")
    }

    /*
     * Where they met, for the recipient's "Met in the room at …" (Flow 5 · B-A): the room of the handle the
     * sender used, only if the two of them really shared it. A handle can travel (a screenshot, a forward), and a
     * request may be allowed by another room they shared; neither makes this one where they met. A raw id has none.
     * Read before the refusals below, so the silent 201 does the same reads as a real request.
     */
    const handleEventId = lobby ? null : (resolveUserRef(ref)?.eventId ?? null)
    const metInEventId =
      handleEventId && (await haveSharedAnEvent(authUser.userId, recipientId, handleEventId)) ? handleEventId : null

    // Check if a request already exists between these users (in either direction)
    const existingRequest = await db.message_requests.findFirst({
      where: {
        OR: [
          { sender_id: authUser.userId, recipient_id: recipientId },
          { sender_id: recipientId, recipient_id: authUser.userId },
        ],
      },
    })

    /*
     * A declined request is not a lock on the person who declined it.
     *
     * The check ignored `status`, so one declined request froze the pair in
     * both directions for good: the sender got "already sent" (right — a
     * rejection is not an invitation to try again, SCRUM-113) and the person
     * who declined got "this user has already sent you a request, check your
     * incoming requests" — about a request that no longer appears there. She
     * had changed her mind and could not say so (SCRUM-182).
     *
     * So: a pending or accepted request in either direction still blocks; a
     * declined one blocks only its sender.
     */
    // Check if a conversation already exists between these users
    const existingConversation = await db.private_conversations.findFirst({
      where: {
        OR: [
          { user1_id: authUser.userId, user2_id: recipientId },
          { user1_id: recipientId, user2_id: authUser.userId },
        ],
      },
    })

    const conflict = !existingRequest
      ? null
      : existingRequest.sender_id === authUser.userId
        ? "You have already sent a request to this user"
        : existingRequest.status !== "declined"
          ? "This user has already sent you a request. Check your incoming requests."
          : null
    // A friend, with or without a DM yet, is "something already exists": the
    // friend DM door is theirs (`POST /friends/:id/conversation`), and a real
    // request to a friend would be a stranger's card in a room.
    const friends = await knownToEachOther(authUser.userId, recipientId)
    const refusal = conflict ?? (existingConversation || friends ? "You already have a conversation with this user" : null)

    if (refusal) {
      /*
       * Say so only to somebody who may already see who this is (SCRUM-371).
       *
       * Each of these 409s is a fact about the pair, and a room handle hides
       * the pair. A friend DM is the sharp case: it deliberately does not make
       * two friends recognisable in a room (`origin_friendship`), yet it
       * answered 409 here — so a friend could send a request to every card on a
       * roster and the one that refused was the friend. An earlier request does
       * the same across events, pinning two handles on one person.
       *
       * So for anyone the room keeps a stranger, "something already exists"
       * reads as a request just made: the same 201 and the same shape, with a
       * fresh random id — not the existing request's id, which the sender may
       * have from before and would recognise, and not one derived from the
       * pair, which a second ask by raw id would reproduce. Nothing is written
       * and nobody is notified: a second request to someone already asked, or
       * one to a friend already in a DM, is not something to deliver.
       *
       * The trade-off: the id is not a row. The respond route answers "not
       * found" for any request that is not yours to answer, so the sender
       * cannot ask it which ids are real; the client is not told either way,
       * which is the point. Someone who can see who this is still gets the
       * 409 — they know the answer already, and `GET /users/:id` hands the app
       * the same facts as `connection`.
       */
      // In the terms of the room the ref came from: a reveal, like or DM
      // elsewhere does not make this room's pseudonym someone you know.
      //
      // Deliberate (SCRUM-752): somebody you matched with who has not revealed
      // to you is not "identified" either, so this is the synthetic 201 for them
      // too — never the 409. The 409 would say "a request or a DM already
      // exists" about an id the match's pseudonym is hiding. They are already in
      // your inbox, where the conversation is.
      if ((await identityForRef(authUser.userId, ref)).identified) {
        /*
         * Leaving is permanent. A closed pair is told "not found", never the
         * 409, which described the old accepted request ("this user has already
         * sent you a request") to somebody who was unmatched: a rejection notice
         * by another name (driven 2026-09-13). Only here, to somebody who can
         * see who this is; to anybody else a closed pair is the silent 201
         * below, as a stranger already asked (SCRUM-1476: a 404 on one handle
         * named the person from another room).
         */
        return existingConversation?.closed_at ? notFoundResponse("User not found") : conflictResponse(refusal)
      }
      await countSilentRequest(authUser.userId)
      return successResponse(
        {
          request: {
            id: randomUUID(),
            recipientId: ref,
            recipient: { id: ref },
            message,
            status: "pending",
            createdAt: new Date(),
          },
        },
        201
      )
    }

    /*
     * Across the recipient's own report the request is stored as already declined, which is how the respond route closes
     * one (SCRUM-1630): it reaches nobody, and to its sender it reads as any request does, now and later. Without its
     * words, which nobody will read.
     */
    const reported = await db.user_reports.findFirst({ where: { reporter_id: recipientId, reported_id: authUser.userId }, select: { id: true } })

    // Create the message request
    const messageRequest = await db.message_requests.create({
      data: {
        sender_id: authUser.userId,
        recipient_id: recipientId,
        message: reported ? null : message,
        status: reported ? "declined" : "pending",
        met_in_event_id: metInEventId,
        // "Met in the Lobby · Your ride": the Lobby room that seats them both, never beside an event room.
        met_in_room_id: lobby?.roomId ?? null,
      },
      include: {
        recipient: { select: { id: true } },
      },
    })

    // Notify recipient of new message request (async, don't await)
    if (!reported) {
      sendPushNotification({
        userId: recipientId,
        title: "New message request",
        // Neither the request's words nor the sender's name: a lock screen is not
        // an authenticated surface. The request list shows who, behind sign-in
        // (launch gate 7, SCRUM-1266).
        body: "Someone wants to connect",
        data: { type: "message_request", requestId: messageRequest.id },
      }).catch((err: unknown) =>
        // Push is best-effort and must not fail the request, but swallowing the
        // error entirely means a broken push pipeline is invisible.
        logger.warn("Push notification failed", {
          context: "message request",
          error: err instanceof Error ? err.message : String(err),
        })
      )
    }

    return successResponse(
      {
        request: {
          id: messageRequest.id,
          // The ref as given: a handle in, the same handle out (SCRUM-371).
          recipientId: ref,
          /*
           * The id only. This carried the recipient's real name and photo back
           * to the sender at the moment of asking — before she had done
           * anything. The request is the crossing from pseudonym to real name,
           * and accepting is what completes it (see the decline route: "the
           * decliner is never named"). A stranger picked off a pseudonymous
           * grid should not learn who she is from the act of asking (SCRUM-182).
           */
          recipient: { id: ref },
          // As sent, not as stored: see `reported`.
          message,
          status: "pending",
          createdAt: messageRequest.created_at,
        },
      },
      201
    )
  } catch (error) {
    logger.error("Create message request error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to create message request")
  }
}

// GET: List incoming message requests
export async function GET(request: NextRequest) {
  try {
    const authUser = await getAuthenticatedUser(request)
    if (!authUser) {
      return unauthorizedResponse("Invalid or expired token")
    }

    const searchParams = request.nextUrl.searchParams
    const status = searchParams.get("status") || "pending"
    const limit = boundedInt(searchParams.get("limit"), 20, 1, 50)
    const offset = boundedInt(searchParams.get("offset"), 0, 0, Number.MAX_SAFE_INTEGER)

    // Validate status
    const validStatuses = ["pending", "accepted", "declined", "blocked"]
    if (!validStatuses.includes(status)) {
      return errorResponse("Invalid status filter")
    }

    // From somebody who can be reached (`REACHABLE`): a deleted, suspended or locked sender's request is in no list.
    const incoming = {
      recipient_id: authUser.userId,
      status: status as "pending" | "accepted" | "declined" | "blocked",
      sender: REACHABLE,
    }
    const totalCount = await db.message_requests.count({ where: incoming })

    // Fetch incoming message requests
    const requests = await db.message_requests.findMany({
      where: incoming,
      include: {
        sender: {
          select: {
            id: true,
            name: true,
            image: true,
          },
        },
        met_in_event: { select: metInSelect },
        met_in_room: { select: metInRoomSelect },
      },
      orderBy: [{ created_at: "desc" }, { id: "desc" }],
      skip: offset,
      take: limit,
    })

    return successResponse({
      requests: requests.map((r) => ({
        id: r.id,
        senderId: r.sender_id,
        sender: {
          id: r.sender.id,
          name: r.sender.name,
          avatar: r.sender.image,
        },
        message: r.message,
        status: r.status,
        createdAt: r.created_at,
        metIn: r.met_in_room ? lobbyMetInFor(r.met_in_room, authUser.userId) : metInFor(r.met_in_event),
      })),
      totalCount,
    })
  } catch (error) {
    logger.error("Get message requests error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to get message requests")
  }
}
