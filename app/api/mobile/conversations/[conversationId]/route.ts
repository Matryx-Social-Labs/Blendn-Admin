import { logger } from "@/lib/logger"
import { NextRequest } from "next/server"
import { cameFromMatch, displayNameInConversation, mayShowRealName, isPseudonymous, theyAskedToSwap } from "@/lib/conversation-identity"
import { db } from "@/lib/db"
import { friendOffersFor } from "@/lib/friend-offer"
import { lensForEvent } from "@/lib/tonight"
import { idInConversation } from "@/lib/conversation-ref"
import { getAuthenticatedUser } from "@/lib/mobile-auth"
import { REACHABLE } from "@/lib/room-people"
import {
  successResponse,
  unauthorizedResponse,
  forbiddenResponse,
  notFoundResponse,
  serverErrorResponse,
  errorResponse,
} from "@/lib/api-response"
import { isUuid } from "@/lib/api-input"

interface RouteParams {
  params: Promise<{ conversationId: string }>
}

// GET /api/mobile/conversations/[conversationId] - Get conversation details
export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const { conversationId } = await params
    if (!isUuid(conversationId)) return errorResponse("Invalid conversation ID format", 400)

    const authUser = await getAuthenticatedUser(request)
    if (!authUser) {
      return unauthorizedResponse("Invalid or expired token")
    }

    const conversation = await db.private_conversations.findUnique({
      // Gone while the other person cannot be reached, as from the inbox; nothing is closed, so it comes back with them.
      where: { id: conversationId, user1: REACHABLE, user2: REACHABLE },
      include: {
        user1: { select: { id: true, name: true, image: true } },
        user2: { select: { id: true, name: true, image: true } },
      },
    })

    if (!conversation) {
      return notFoundResponse("Conversation not found")
    }

    // Verify user is part of the conversation
    if (
      conversation.user1_id !== authUser.userId &&
      conversation.user2_id !== authUser.userId
    ) {
      return forbiddenResponse("Not authorized to view this conversation")
    }

    // Closed conversations are gone for both people. Retained for moderation,
    // not readable by the participants -- see lib/conversations.ts.
    if (conversation.closed_at) {
      return notFoundResponse("Conversation not found")
    }

    const otherUser =
      conversation.user1_id === authUser.userId
        ? conversation.user2
        : conversation.user1

    // Same gate as the inbox. A detail view that named someone the list had
    // kept pseudonymous would make the rule one tap deep.
    const theyRevealed = mayShowRealName(conversation, otherUser.id)
    const isUser1 = conversation.user1_id === authUser.userId
    const [friends, lens] = await Promise.all([
      friendOffersFor(authUser.userId, [conversation]),
      /*
       * The room this pair matched in asks one question; the thread opens with it (Flow 5 D-A). Category data, never
       * an answer or an identity, so both sides get it alike. Only a match: a message request was never in a room together.
       */
      cameFromMatch(conversation) && conversation.origin_event_id ? lensForEvent(conversation.origin_event_id) : null,
    ])
    const friend = friends.get(conversation.id)

    return successResponse({
      id: conversation.id,
      otherUser: {
        ...otherUser,
        id: idInConversation(conversation, authUser.userId, otherUser.id),
        name: displayNameInConversation(conversation, otherUser.id, otherUser.name),
        image: theyRevealed ? otherUser.image : null,
      },
      /** Same field as the inbox, so the thread header and the row agree. */
      fromMatch: cameFromMatch(conversation),
      /** The lens of the room they matched in, `{ key, question }`, or null (no room, no mapping, or not a match). */
      lens,
      /** False for an accepted message request: real names throughout, nothing to reveal. */
      pseudonymous: isPseudonymous(conversation),
      youRevealed: isUser1 ? conversation.user1_revealed : conversation.user2_revealed,
      /** Your own room pseudonym in this conversation, so the reveal strip draws your side as they see it. Null for a message request. */
      yourPseudonym: (isUser1 ? conversation.user1_pseudonym : conversation.user2_pseudonym) ?? null,
      theyRevealed,
      /** Whether to offer "add as friend": a match, both revealed (lib/friend-offer.ts). */
      friend,
      /** They tapped Swap names and you have not: "they want to swap". */
      revealRequested: theyAskedToSwap(conversation, authUser.userId),
      createdAt: conversation.created_at,
      lastMessageAt: conversation.last_message_at,
    })
  } catch (error) {
    logger.error("Get conversation error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to get conversation")
  }
}
