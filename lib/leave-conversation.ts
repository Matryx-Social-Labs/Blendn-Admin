import type { Prisma } from "@prisma/client"
import { closeConversation } from "@/lib/conversations"
import { dropCrewInvitesBetween } from "@/lib/crews/blocks"
import { blockPairIn } from "@/lib/block-pair"
import { conversationSeen } from "@/lib/block-seen"
import { eitherWay, holdingPair, lockPair, matchSelect } from "@/lib/friends"

/**
 * One person leaves a conversation: an unmatch, or a block. The app's only door
 * is `POST /conversations/:id/leave`; `DELETE /conversations/:id` is the older
 * one. Both close through here, so they cannot disagree about what leaving does.
 *
 * Inside the caller's transaction, and **first the pair's lock** — the one a
 * friend request, an accept and a block already take (`lockPair`) — so a request
 * racing this either lands before it (and a block severs it below) or sees the
 * conversation closed and is refused.
 *
 * - `unmatch` closes the conversation. A friendship is left standing:
 *   unfriending is not blocking.
 * - `block` also records the block, cancels message requests either way, and
 *   severs the friendship with any friend request, exactly as
 *   `POST /users/:id/block` does. A block that left the friendship would keep
 *   the blocked person on the blocker's list, one tap from a DM — and bring it
 *   back on an unblock.
 */
export async function leaveConversationIn(
  tx: Prisma.TransactionClient,
  leaver: { conversationId: string; userId: string; otherId: string; action: "unmatch" | "block" }
): Promise<void> {
  const { conversationId, userId, otherId, action } = leaver
  await lockPair(tx, userId, otherId)
  const pseudonymous = holdingPair(await tx.private_conversations.findUnique({ where: { id: conversationId }, select: matchSelect }))
  // Idempotent, and scoped by `closed_at: null`, so a retry never rewrites who left or when.
  await closeConversation(conversationId, userId, action, tx)
  // A friend request held until the two swap names dies with the match: a closed
  // conversation never releases anything. One held between two who had swapped
  // stays, still "requested" to its sender, as a delivered one does.
  if (pseudonymous) await tx.friend_requests.deleteMany({ where: { ...eitherWay(userId, otherId), held_at: { not: null } } })

  // A block is the shared helper's: the block row, requests, the friendship,
  // and the conversation (already closed above, so it finds nothing to close).
  if (action === "block") {
    await blockPairIn(tx, userId, otherId, await conversationSeen(tx, conversationId, otherId))
    return
  }
  // Leaving is permanent either way, so a crew invite between them goes too
  // (C5/C6): a closed pair is kept apart on every crew surface.
  await dropCrewInvitesBetween(tx, userId, otherId)
}
