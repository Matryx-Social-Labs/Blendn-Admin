import { db } from "@/lib/db"
import { VISIBLE_DM } from "@/lib/dm-moderation"
import { displayNameInConversation, type ConversationIdentity } from "@/lib/conversation-identity"
import { emitDelivered, emitRead, READ_RECEIPT_BATCH } from "@/lib/socket-server"

/**
 * Opening a DM thread's first page, as the reader sees it.
 *
 * Where the unread start is answered **before** anything is marked, so the app
 * can open there with an "Unread messages" divider (SCRUM-406). Then the whole
 * thread is read and delivered — not only the page: marking the newest 50 left
 * an older unread behind, and the Banter kept a dot on a thread you had just
 * opened. Delivery and the read are told to the conversation, so the sender's
 * ✓ becomes ✓✓ and then read (the read only with the reader's receipts on).
 *
 * Hidden messages are outside `VISIBLE_DM` and stay as they are: never shown,
 * never counted, never read.
 */
export async function openThread(
  conversationId: string,
  viewerId: string
): Promise<{ firstUnreadId: string | null; unreadCount: number }> {
  const incoming = { conversation_id: conversationId, sender_id: { not: viewerId }, ...VISIBLE_DM }
  const unread = { ...incoming, is_read: false }
  const undelivered = { ...incoming, delivered_at: null }
  const newest = { orderBy: { created_at: "desc" as const }, select: { id: true }, take: READ_RECEIPT_BATCH }
  const [first, unreadCount, readIds, deliveredIds] = await Promise.all([
    db.private_messages.findFirst({ where: unread, orderBy: { created_at: "asc" }, select: { id: true } }),
    db.private_messages.count({ where: unread }),
    // What the emits name: the newest only, which is all an open thread shows.
    db.private_messages.findMany({ where: unread, ...newest }).then((rows) => rows.map((m) => m.id)),
    db.private_messages.findMany({ where: undelivered, ...newest }).then((rows) => rows.map((m) => m.id)),
  ])

  /*
   * The writes are the predicates, not id lists, so a backlog of any size is
   * one statement each. Read counts as delivered (SCRUM-408), and every unread
   * message is delivered by the second. A message arriving between the reads
   * above and these writes is marked but not named in the emit; the next open
   * names it. That is the whole cost of not locking.
   */
  if (unreadCount > 0) await db.private_messages.updateMany({ where: unread, data: { is_read: true } })
  if (deliveredIds.length > 0) await db.private_messages.updateMany({ where: undelivered, data: { delivered_at: new Date() } })
  emitDelivered(conversationId, deliveredIds)
  emitRead(conversationId, readIds, viewerId)
  return { firstUnreadId: first?.id ?? null, unreadCount }
}

/** What a reply quotes, loaded with the message. */
export const replyToSelect = {
  select: {
    id: true,
    sender_id: true,
    message_text: true,
    media_type: true,
    moderation_status: true,
    sender: { select: { name: true } },
  },
} as const

export interface ReplyQuote {
  id: string
  /** The quoted author as the reader knows them: a pseudonym until they reveal. */
  senderName: string
  text: string | null
  mediaType: string | null
  /** Hidden by moderation: the quote says so rather than showing it. */
  unavailable: boolean
}

const QUOTE_MAX = 140

export function quoteOf(
  conversation: ConversationIdentity,
  reply: {
    id: string
    sender_id: string
    message_text: string | null
    media_type: string | null
    moderation_status: string | null
    sender: { name: string | null }
  } | null
): ReplyQuote | null {
  if (!reply) return null
  const unavailable = reply.moderation_status === "hidden"
  const text = unavailable || !reply.message_text
    ? null
    : reply.message_text.length > QUOTE_MAX
      ? `${reply.message_text.slice(0, QUOTE_MAX - 1)}…`
      : reply.message_text
  return {
    id: reply.id,
    senderName: displayNameInConversation(conversation, reply.sender_id, reply.sender.name),
    text,
    mediaType: unavailable ? null : reply.media_type,
    unavailable,
  }
}

/**
 * Loading the inbox is the app having your messages: everything sent to you in
 * a live conversation is delivered — not read (SCRUM-408). Told per
 * conversation, so a sender with that thread open sees ✓✓.
 */
export async function markInboxDelivered(viewerId: string): Promise<void> {
  const rows = await db.private_messages.findMany({
    where: {
      sender_id: { not: viewerId },
      delivered_at: null,
      ...VISIBLE_DM,
      conversation: { closed_at: null, OR: [{ user1_id: viewerId }, { user2_id: viewerId }] },
    },
    select: { id: true, conversation_id: true },
    take: 500,
  })
  if (rows.length === 0) return
  /*
   * It never waits for a row (SCRUM-1670). A thread being opened, "mark all
   * read" and a test's clean-up take the same rows in an order of their own, so
   * a mark that waited while it held others could deadlock with them, and
   * Postgres may end theirs. A row skipped here is delivered by the write
   * that holds it, or by the next load. Only the rows marked are told.
   */
  const marked = await db.$queryRaw<{ id: string; conversation_id: string }[]>`
    UPDATE private_messages SET delivered_at = now()
     WHERE id = ANY(ARRAY(
       SELECT id FROM private_messages
        WHERE id = ANY(${rows.map((r) => r.id)}::uuid[]) AND delivered_at IS NULL
          FOR NO KEY UPDATE SKIP LOCKED))
    RETURNING id, conversation_id`
  const byConversation = new Map<string, string[]>()
  for (const r of marked) byConversation.set(r.conversation_id, [...(byConversation.get(r.conversation_id) ?? []), r.id])
  for (const [conversationId, ids] of byConversation) emitDelivered(conversationId, ids)
}

