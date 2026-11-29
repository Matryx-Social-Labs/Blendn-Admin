import type { Prisma } from "@prisma/client"

import { logger } from "@/lib/logger"
import { db } from "@/lib/db"
import { keptApartFrom } from "@/lib/conversations"
import { emitChatMessage } from "@/lib/socket-server"
import { notifyRoomReply } from "@/lib/push-notifications"
import { crewMemberImages } from "@/lib/identity"
import { roomHandle, type RoomScope } from "@/lib/room-handle"
import { admittedTo, roomOwnerDenial, withOwnerDoor } from "@/lib/room-kind"
import { isRoomMuted } from "@/lib/room-mute"
import { checkInCount, liveInVenueDay } from "@/lib/chat-window"

/**
 * Getting a message to the room. One implementation, because there were two
 * write paths and only one of them did it.
 *
 * ## The bug
 *
 * `POST /events/:id/chat` persisted a message and stopped. No socket emit, no
 * push. So a message sent from the event chat screen was **invisible to
 * everyone else until they re-polled** — which for anyone with the room already
 * open meant it simply never arrived. The sibling endpoint,
 * `POST /chat/groups/:id/messages`, writing to the same `chat_messages` table
 * for the same group, has always done both.
 *
 * Copying the block would have made two paths that both deliver, which is
 * better and still two. This is the shared half, and it is the shape §4b of the
 * rebuild plan calls `postToRoom`: delivery is part of the write, not an
 * optional postscript.
 *
 * ## Blocks are resolved once
 *
 * Both the socket emit and the reply push filter on the same set, and the
 * REST history filters on it too — so the three surfaces cannot disagree about
 * who is in the room. Fetching it twice would be how they start to.
 *
 * ## Never throws
 *
 * The message is already committed by the time this runs. A failed push must
 * not turn a delivered message into a 500 for the sender, and a failed emit
 * must not stop the push. Both are logged.
 *
 * ## The push is not awaited
 *
 * The emit goes out before this returns; a reply's push (parent re-read,
 * membership, mute window, bell row, push tokens, an HTTPS call to Expo) held
 * the sender's 201 for ~230-260 ms for nothing the sender can see. Nothing
 * depended on it: the comment that once said awaiting kept the sender's answer
 * behind the room's copy was corrected in #519 (SCRUM-440) — the emit is
 * fire-and-forget either way. It runs on, and `pushed` settles when it has,
 * for the tests; it never rejects.
 */
export async function deliverToRoom(input: {
  chatGroupId: string
  /** The room's handle scope (`roomScope`): the push names the sender by their handle in it. */
  scope: RoomScope
  groupName: string | null
  senderId: string
  senderAnonName: string
  message: {
    id: string
    content: string
    type: string
    user_id: string
    created_at: Date
    parent_id?: string | null
    metadata?: Prisma.JsonValue
  }
  /** What the lock screen says. Not the content for anything but text. */
  preview: string
  /**
   * `keptApartFrom(sender)`, when the caller already started it: it is
   * independent of the write and of the moderation wait, so it ran beside them.
   * For a system user's line, whoever it is kept from (a hidden crew's wave).
   */
  blocked?: Promise<string[]>
  /**
   * The author of the message this one replies to, when the caller already has
   * it (the create's `parent_message`). Left out, the push reads it.
   */
  parentAuthorId?: string | null
}): Promise<{ pushed: Promise<void> }> {
  const { chatGroupId, senderId, senderAnonName, message } = input

  let senderBlocked: string[] = []
  try {
    // Who must not get this sender's line: blocks, closed pairs and whoever reported them (`keptApartFrom`).
    senderBlocked = await (input.blocked ?? keptApartFrom(senderId))
  } catch (error) {
    /*
     * Fail **closed on delivery**, not open.
     *
     * If we cannot tell who has blocked this sender, pushing to everyone would
     * put a blocked person's message on somebody's lock screen — the exact harm
     * the filter exists for. Skipping delivery costs a message that appears on
     * the next poll; getting it wrong costs the thing block means.
     */
    logger.error("Room delivery skipped: could not resolve blocks", {
      chatGroupId,
      error: error instanceof Error ? error.message : String(error),
    })
    return { pushed: Promise.resolve() }
  }

  try {
    // A crew's room shows its members' photos, as the history does; no other kind does (`crewMemberImages`).
    const crewImage =
      typeof input.scope !== "string" && input.scope.kind === "crew"
        ? (await crewMemberImages({ id: chatGroupId, kind: "crew" }, [senderId])).get(senderId)
        : undefined
    emitChatMessage(
      chatGroupId,
      {
        id: message.id,
        content: message.content,
        type: message.type,
        userId: message.user_id,
        userName: senderAnonName,
        userImage: crewImage,
        createdAt: message.created_at.toISOString(),
        parentId: message.parent_id || undefined,
        // A system line says what it is in its metadata, live as in the history (SCRUM-1110).
        ...(message.type === "system" && message.metadata ? { metadata: message.metadata } : {}),
      },
      senderBlocked,
      input.scope
    )
  } catch (error) {
    logger.error("Room socket emit failed", {
      chatGroupId,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  return { pushed: pushReplyAuthor(input, senderBlocked) }
}

/**
 * The push goes to one person or nobody: the author of the message this one
 * replies to. Every other room message is for whoever has the room open —
 * see `notifyRoomReply` for why the room stopped pushing to everyone.
 * Never rejects.
 */
async function pushReplyAuthor(input: Parameters<typeof deliverToRoom>[0], senderBlocked: string[]): Promise<void> {
  const { chatGroupId, senderId, senderAnonName, message } = input
  if (!message.parent_id) return

  try {
    const recipientId =
      input.parentAuthorId !== undefined
        ? input.parentAuthorId
        : (await db.chat_messages.findUnique({ where: { id: message.parent_id }, select: { user_id: true } }))?.user_id
    // A lock screen is the loudest surface in the product. Somebody in a block
    // with this sender must not get a notification from them.
    if (!recipientId || recipientId === senderId || senderBlocked.includes(recipientId)) return

    // Still in the room: `left` and `banned` are gone, `muted` still reads.
    const membership = await db.chat_group_members.findUnique({
      where: { chat_group_id_user_id: { chat_group_id: chatGroupId, user_id: recipientId } },
      select: {
        status: true,
        notification_preferences: true,
        last_allowed_at: true,
        chat_group: {
          select: {
            kind: true,
            crew_id: true,
            blend_id: true,
            event: { select: { id: true, status: true, deleted_at: true, kind: true, ...checkInCount(recipientId) } },
          },
        },
      },
    })
    if (membership?.status !== "active" && membership?.status !== "muted") return
    // The room's door, for every kind: nobody its owner no longer admits is pushed from it.
    // …read for this room's kind alone (`withOwnerDoor`).
    const room = await withOwnerDoor(chatGroupId, recipientId, membership.chat_group)
    if (roomOwnerDenial(room, recipientId)) return
    // An event's room is its check-ins and its hosts (D-064): a member row an RSVP wrote hears nothing from it.
    if (!(await admittedTo(recipientId, room))) return
    // A venue day's room is the people live in it: an ended Go Live hears nothing from it.
    if (room.event && !liveInVenueDay(room.event, membership)) return
    // And they have not silenced the room (`POST /chat/groups/:id/mute`).
    if (isRoomMuted(membership.notification_preferences)) return

    await notifyRoomReply({
      recipientId,
      senderName: senderAnonName,
      groupName: input.groupName || "Group Chat",
      preview: input.preview,
      chatGroupId,
      senderHandle: roomHandle(input.scope, senderId),
      // Which kind of room the tap opens (step 9 review, H2): a crew's or a
      // Blend's is not an event's, and the app routes on this.
      room: {
        kind: membership.chat_group.kind,
        crewId: membership.chat_group.crew_id,
        blendId: membership.chat_group.blend_id,
      },
    })
  } catch (error) {
    logger.error("Room push notification failed", {
      chatGroupId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** What a lock screen shows for a message of this type. */
export function previewFor(type: string, content: string): string {
  if (type === "image") return "📷 Photo"
  if (type === "video") return "🎥 Video"
  return content
}
