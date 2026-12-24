import { logger } from "@/lib/logger"
import { NextRequest } from "next/server"
import { z } from "zod"
import { ConversationClosedError, blockedEitherWay, openConversation, reportsBetween } from "@/lib/conversations"
import { db } from "@/lib/db"
import { eventAccessResponse, participationRefusal } from "@/lib/event-access"
import { lockPair } from "@/lib/friends"
import { getAuthenticatedUser } from "@/lib/mobile-auth"
import { rateLimit, userLimit } from "@/lib/rate-limit"
import { sendPushNotification } from "@/lib/push-notifications"
import {
  successResponse,
  unauthorizedResponse,
  validationErrorResponse,
  errorResponse,
  conflictResponse,
  forbiddenResponse,
  notFoundResponse,
  serverErrorResponse,
} from "@/lib/api-response"
import { readJson, isUuid } from "@/lib/api-input"
import { evictBlockedFromBlends } from "@/lib/crews/like"
import { blockPairIn } from "@/lib/block-pair"
import { requestSeen } from "@/lib/block-seen"
import { notifyFriendshipChanged } from "@/lib/room-friends"
import { closeConversationRoom } from "@/lib/socket-server"
import { REACHABLE } from "@/lib/room-people"

interface RouteParams {
  params: Promise<{ requestId: string }>
}

const respondSchema = z.object({
  action: z.enum(["accept", "decline", "block"]),
})

/** The answer about a request that is not waiting any more. A declined one is gone, whoever closed it (SCRUM-1630). */
const notPending = (status?: string) =>
  !status || status === "declined" ? notFoundResponse("Message request not found") : errorResponse(`This request has already been ${status}`)

/** The request was answered elsewhere, or its sender's account ended, while this accept opened its conversation. Thrown, so all of the accept rolls back. */
class AnsweredElsewhereError extends Error {}

export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const authUser = await getAuthenticatedUser(request)
    if (!authUser) {
      return unauthorizedResponse("Invalid or expired token")
    }

    const limited = await rateLimit(request, userLimit("write", "message-request-respond", authUser.userId))
    if (limited) return limited

    const { requestId } = await params

    if (!isUuid(requestId)) {
      return errorResponse("Invalid request ID format", 400)
    }

    const body = await readJson(request)
    const parsed = respondSchema.safeParse(body)
    if (!parsed.success) {
      return validationErrorResponse(parsed.error)
    }

    const { action } = parsed.data

    // Accepting opens a conversation: an account known to be under 18 may not (SCRUM-1169). Decline and block stay open to everyone.
    if (action === "accept") {
      const denial = await participationRefusal(authUser.userId)
      if (denial?.kind === "age") return eventAccessResponse(denial)
    }

    // Get the message request
    // From somebody who cannot be reached (`REACHABLE`) there is no request to accept or decline; a block stays open to everyone.
    const messageRequest = await db.message_requests.findFirst({
      where: { id: requestId, ...(action !== "block" && { sender: REACHABLE }) },
      include: {
        sender: {
          select: {
            id: true,
            name: true,
            image: true,
          },
        },
      },
    })

    /*
     * A request that is not yours to answer is, to you, not found.
     *
     * This said 403 "You can only respond to requests sent to you", which told
     * a sender their id was real — and `POST /message-requests` now answers a
     * request it will not deliver with an id that is not (SCRUM-371). Two
     * answers would let a sender check which of their requests exist, and so
     * which room handle was their friend.
     */
    if (!messageRequest || messageRequest.recipient_id !== authUser.userId) {
      return notFoundResponse("Message request not found")
    }

    // Verify the request is still pending. A block does not need it to be: it is about the person.
    if (action !== "block" && messageRequest.status !== "pending") return notPending(messageRequest.status)

    const now = new Date()

    // Map action to status
    const statusMap = {
      accept: "accepted",
      decline: "declined",
      block: "blocked",
    } as const

    const newStatus = statusMap[action]

    let conversationId: string | null = null

    if (action === "accept") {
      /*
       * Decided under the pair's lock, so a block or a report comes before the accept, and is seen here, or after it
       * (SCRUM-1630). A request can sit pending for days, and `accepted` is what lets two people talk (`mayConverse`),
       * so it is written only after both are checked.
       */
      const outcome = await db.$transaction(async (tx) => {
        await lockPair(tx, messageRequest.sender_id, authUser.userId)
        const current = await tx.message_requests.findUnique({ where: { id: requestId }, select: { status: true } })
        if (current?.status !== "pending") return notPending(current?.status)
        if (await blockedEitherWay(messageRequest.sender_id, authUser.userId, tx)) {
          return forbiddenResponse("This request can no longer be accepted")
        }
        // A report by either one: closed as a decline is, which tells the sender nothing, and gone for the recipient.
        if ((await reportsBetween([messageRequest.sender_id], [authUser.userId], tx)).size > 0) {
          await tx.message_requests.update({ where: { id: requestId }, data: { status: "declined", responded_at: now, updated_at: now } })
          return notPending("declined")
        }
        let opened: string | ReturnType<typeof conflictResponse>
        try {
          // The shared helper sorts the pair, so one pair never has two rows.
          opened = (await openConversation(messageRequest.sender_id, authUser.userId, undefined, tx)).id
        } catch (e) {
          // These two left each other before. Accepting a request cannot undo
          // that -- leaving is permanent -- and silently handing back the closed
          // row would give both sides a thread that is invisible in their inbox
          // and refuses every message.
          if (!(e instanceof ConversationClosedError)) throw e
          opened = conflictResponse("This conversation was closed and cannot be reopened")
        }
        // Last: an account deletion locks the person before their requests, so this row is not held while the conversation waits for them.
        // Still pending, or it throws and all of this rolls back: a decline or a block from another phone may have come first.
        const { count } = await tx.message_requests.updateMany({
          where: { id: requestId, status: "pending" },
          data: { status: newStatus, responded_at: now, updated_at: now },
        })
        // The sender is asked for again as well: the conversation may have waited for the end of their account (SCRUM-1668).
        if (count === 0 || (await tx.user.count({ where: { id: messageRequest.sender_id, ...REACHABLE } })) === 0) throw new AnsweredElsewhereError()
        return opened
      }).catch(async (e: unknown) => {
        if (!(e instanceof AnsweredElsewhereError)) throw e
        // Read after the rollback: what a later try would be told.
        return notPending((await db.message_requests.findFirst({ where: { id: requestId, sender: REACHABLE }, select: { status: true } }))?.status)
      })
      if (typeof outcome !== "string") return outcome
      conversationId = outcome
    } else if (action === "decline") {
      // Decided under the same lock, over a request that still waits (SCRUM-1668).
      const lost = await db.$transaction(async (tx) => {
        await lockPair(tx, messageRequest.sender_id, authUser.userId)
        const current = await tx.message_requests.findUnique({ where: { id: requestId }, select: { status: true } })
        if (current?.status !== "pending") return notPending(current?.status)
        await tx.message_requests.update({ where: { id: requestId }, data: { status: newStatus, responded_at: now, updated_at: now } })
        return null
      })
      if (lost) return lost
    } else {
      /*
       * "Block" has to actually block: the status is a label on a request, the
       * block is a fact about two people. So it is the same block as every other
       * door (lib/block-pair.ts), whatever became of the request (SCRUM-1737):
       * the row, the friendship and every friend request, crew invites, the
       * conversation, and the request itself if it still waits. One commit, and
       * idempotent, so a retry is safe. Nothing here writes the request again:
       * a second write in one transaction checks its foreign keys again, which
       * locks both people while the request's row is held, and an account
       * deletion locks the person before their requests.
       */
      const seen = await requestSeen(messageRequest)
      const closedId = await db.$transaction((tx) => blockPairIn(tx, authUser.userId, messageRequest.sender_id, seen))

      // After the commit: none of these can take the block back.
      if (closedId) closeConversationRoom(closedId)
      void notifyFriendshipChanged(authUser.userId, messageRequest.sender_id)
      // Out of any Blend room that now refuses them; the Blend goes on for the rest (D-9).
      await evictBlockedFromBlends(authUser.userId, messageRequest.sender_id)
    }

    /*
     * Only an accept tells the sender anything (SCRUM-621).
     *
     * A decline is not delivered: the product has no declined state, and the
     * owner ruled on 2026-10-09 (N1) that a no is silent -- no push, no bell
     * row, nothing the sender reads changes. This used to push "Message request
     * declined" to their devices; its bell row only failed to land by accident
     * (`conversationId: undefined` is not storable JSON), so the push was the
     * whole leak. The sender's own list still reads the request as it always
     * has, and `block` was never announced.
     *
     * The accepter is not named on it (launch gate 7, SCRUM-1266). The request
     * is the crossing to real names, but in the app, behind sign-in: a lock
     * screen is not an authenticated surface. The conversation the push opens
     * shows who.
     */
    if (action === "accept") {
      // Async, don't await: push is best-effort and must not fail the request.
      sendPushNotification({
        userId: messageRequest.sender_id,
        title: "Message request accepted",
        body: "Your message request was accepted",
        data: {
          type: "message_request_response",
          requestId,
          conversationId: conversationId ?? undefined,
        },
      }).catch((err: unknown) =>
        // Swallowing the error entirely would make a broken push pipeline invisible.
        logger.warn("Push notification failed", {
          context: "message request response",
          error: err instanceof Error ? err.message : String(err),
        })
      )
    }

    return successResponse({
      success: true,
      status: newStatus,
      conversationId,
      sender: {
        id: messageRequest.sender.id,
        name: messageRequest.sender.name,
        avatar: messageRequest.sender.image,
      },
    })
  } catch (error) {
    logger.error("Respond to message request error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to respond to message request")
  }
}
