import { logger } from "@/lib/logger"
import { NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import { getAuthenticatedUser } from "@/lib/mobile-auth"
import { keptApartFrom, keptApartIn } from "@/lib/conversations"
import { db } from "@/lib/db"
import { tallyReactions } from "@/lib/reactions"
import { answeredWaves, hiddenWaveLineIds } from "@/lib/crews/wave-lines"
import { deliverToRoom, previewFor } from "@/lib/room-delivery"
import { idForViewer } from "@/lib/room-handle"
import { crewMemberImages, namesInRoom } from "@/lib/identity"
import { rateLimit, userLimit } from "@/lib/rate-limit"
import { moderateMessage, checkSpam, preSaveCheck, inlineFlags, recordHide } from "@/lib/moderation"
import { bannedRefusal, checkAndAutoUnmute, hideMessage, flagForReview, checkAndAutoMute, mutedByOf } from "@/lib/moderation/actions"
import { mutedRefusalResponse } from "@/lib/muted-refusal-response"
import { notChecked, type ModerationCheck } from "@/lib/moderation/openai-moderation"
import { textCheckFor } from "@/lib/moderation/staging-override"
import { discardAndRefuse, refuseBigRoomWhileDown, verdictForBigRoom } from "@/lib/moderation/degraded-room"
import { raceTiming } from "@/lib/moderation/send-race-log"
import {
  successResponse,
  errorResponse,
  unauthorizedResponse,
  forbiddenResponse,
  notFoundResponse,
  validationErrorResponse,
  serverErrorResponse,
  ErrorCode,
  spamBlockedResponse,
  checkInRequiredResponse,
} from "@/lib/api-response"
import { broadcastAuthorSelect, roomSenderName } from "@/lib/broadcast-author"
import { answerRoomRetry, findRoomSend, replayRoomRetry } from "@/lib/room-retry"
import { chatClosedMessage, checkInCount, LEFT_ROOM_MESSAGE, NOT_LIVE_MESSAGE } from "@/lib/chat-window"
import { checkInDoorFor } from "@/lib/event-access"
import { admittedTo, withOwnerDoor, mayWriteToRoomFor, roomOwnerDenial, roomReadDenialFor, roomScope } from "@/lib/room-kind"
import { markRoomRead } from "@/lib/chat-list"
import { replyCounts } from "@/lib/reply-counts"
import { roomMessageWords } from "@/lib/validations/chat"
import { readJson, isUuid } from "@/lib/api-input"
import { boundedInt } from "@/lib/pagination"

const sendMessageSchema = z.object({
  content: z.string().min(1, "Message content is required").max(4000),
  ...roomMessageWords,
  parentId: z.string().uuid().optional(),
  /** The app's own id for this send: a retry with it returns the first write (SCRUM-410). */
  clientId: z.string().uuid().optional(),
})

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ chatGroupId: string }> }
) {
  try {
    const user = await getAuthenticatedUser(request)
    if (!user) {
      return unauthorizedResponse("Authentication required")
    }

    const { chatGroupId } = await params
    const { searchParams } = new URL(request.url)

    if (!isUuid(chatGroupId)) {
      return errorResponse("Invalid chat group ID format", 400)
    }

    // Pagination params
    const limit = boundedInt(searchParams.get("limit"), 50, 1, 100)
    const before = searchParams.get("before") // cursor for pagination
    if (before && !isUuid(before)) return errorResponse("Invalid cursor", 400)

    // Check if chat group exists and user is a member
    // The owner's door is read for this room's kind alone (`withOwnerDoor`): an event's room has none.
    const chatGroup = await withOwnerDoor(
      chatGroupId,
      user.userId,
      await db.chat_groups.findUnique({
        where: { id: chatGroupId },
        include: {
          members: {
            where: { user_id: user.userId },
          },
          event: { select: { id: true, start_time: true, end_time: true, status: true, deleted_at: true, kind: true, ...broadcastAuthorSelect, ...checkInCount(user.userId) } },
        },
      })
    )

    if (!chatGroup) {
      return notFoundResponse("Chat group not found")
    }

    // Any membership row used to pass, `banned` included (SCRUM-205); and a
    // room that is not an event's asks its owner too (F8).
    const membership = chatGroup.members[0]
    // An event's room asks for a check-in or a host (D-064): a member row alone is not enough. Only asked of a member.
    const admitted = membership ? await admittedTo(user.userId, chatGroup) : false
    const denial = roomReadDenialFor(chatGroup, membership && { ...membership, admitted }, user.userId)
    if (denial === "hidden") {
      // Still 404 / NOT_FOUND. A member is also told what closed (RC8: the app
      // can say "this crew is gone" by name); a caller with no membership row
      // gets the bare 404, so a guessed id never learns a name.
      if (!membership) return notFoundResponse("Chat group not found")
      return NextResponse.json(
        {
          success: false,
          error: "Chat group not found",
          errorCode: ErrorCode.NOT_FOUND,
          reasonCode: "ROOM_CLOSED",
          roomKind: chatGroup.kind,
          roomName: chatGroup.name,
        },
        { status: 404 }
      )
    }
    if (denial === "not_member") {
      // No row at an event's room its event page opens for them: told to check in, and which event (SCRUM-1560).
      const eventId = membership ? null : await checkInDoorFor(user.userId, chatGroup)
      return eventId ? checkInRequiredResponse(eventId) : forbiddenResponse("You are not a member of this chat group")
    }
    if (denial === "banned") return errorResponse(bannedRefusal(membership), 403, ErrorCode.USER_BANNED)
    if (denial === "check_in_required") return checkInRequiredResponse(chatGroup.event?.id)
    if (denial === "not_live") return errorResponse(NOT_LIVE_MESSAGE, 403, ErrorCode.NOT_LIVE)

    // Build query for messages — include moderation-hidden messages
    // so the sender can see "This message was removed" placeholders
    /*
     * A blocked person's messages do not appear in the room.
     *
     * `blocked_users` had never been consulted anywhere in group chat, so
     * blocking someone removed your ability to DM them and nothing else --
     * their messages still arrived in the history, over the socket and as a
     * push notification.
     */
    // …nor a closed pair's, nor the reported's, in any room (`keptApartIn`).
    // In a crew's, a hidden crew's wave (`hiddenWaveLineIds`).
    const [blockedIds, hiddenLineIds] = await Promise.all([
      keptApartIn(user.userId),
      chatGroup.kind === "crew" ? hiddenWaveLineIds(user.userId, chatGroupId) : [],
    ])
    const hiddenLines = new Set(hiddenLineIds)
    const keptApart = new Set(blockedIds)

    const whereClause: Record<string, unknown> = {
      chat_group_id: chatGroupId,
      ...(blockedIds.length ? { user_id: { notIn: blockedIds } } : {}),
      ...(hiddenLineIds.length ? { id: { notIn: hiddenLineIds } } : {}),
      OR: [
        { deleted_at: null },
        { moderation_status: "hidden", user_id: user.userId },
      ],
    }

    // If cursor provided, get messages before that message
    if (before) {
      // Of this room only: another room's message id must not move this page (API L10).
      const cursorMessage = await db.chat_messages.findFirst({
        where: { id: before, chat_group_id: chatGroupId },
        select: { created_at: true },
      })

      if (cursorMessage) {
        whereClause.created_at = { lt: cursorMessage.created_at }
      }
    }

    // Fetch messages
    const messages = await db.chat_messages.findMany({
      where: whereClause,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            image: true,
          },
        },
        reactions: {
          select: {
            id: true,
            emoji: true,
            user_id: true,
          },
        },
        parent_message: {
          select: {
            id: true,
            type: true,
            metadata: true,
            content: true,
            deleted_at: true,
            moderation_status: true,
            user: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        // A poll message's poll, for `pollId`. One join on the page, not a lookup each.
        poll: { select: { id: true } },
      },
      orderBy: { created_at: "desc" },
      take: limit + 1, // Fetch one extra to check if there are more
    })

    // Check if there are more messages
    const hasMore = messages.length > limit
    const messagesToReturn = hasMore ? messages.slice(0, limit) : messages

    /*
     * Reading the newest page is reading the room: the read marker the event
     * chat route writes (`GET /events/:eventId/chat`), here for every kind —
     * a crew's or a Blend's room is read only through this route, and its row
     * in `GET /chat/groups` counted everything as unread for ever without it.
     */
    const markRead =
      !before && membership && messagesToReturn.length > 0 ? markRoomRead(chatGroupId, user.userId, messagesToReturn[0].id) : null

    // Reverse to get chronological order (oldest first within the batch)
    messagesToReturn.reverse()

    /*
     * The pseudonym map, scoped to this page rather than to the whole room.
     *
     * This used to load every `chat_group_members` row for the group before
     * the messages were even fetched — so a 500-person room paid 500 rows to
     * render 50 messages, and the cost grew with the room while the need did
     * not. The map has exactly two consumers, the sender and the quoted
     * message's author, and both are inside the page.
     *
     * Same answer, bounded by `limit`. Not a `take:` — a cap here would be
     * wrong rather than slow, because the members a cap dropped would render
     * as "Attendee" and that is the K3.2 misattribution bug, arriving by a
     * different route.
     */
    const pseudonymFor = new Set<string>()
    for (const m of messagesToReturn) {
      pseudonymFor.add(m.user.id)
      if (m.parent_message) pseudonymFor.add(m.parent_message.user.id)
    }
    /*
     * The reply counts, for this page's messages. `_count.replies` on the page's
     * query made Prisma join a COUNT(*) GROUP BY over every message on the
     * platform (a HashAggregate over a Seq Scan of chat_messages). The same
     * numbers, from the `parent_id` index, beside the read marker and the names,
     * which wait on nothing here.
     */
    const [, anonMap, repliesByParent, crewImages, waveAnswers] = await Promise.all([
      markRead,
      // The room's own naming rule: pseudonyms, or first names in a crew's (`namesInRoom`).
      namesInRoom(chatGroup, [...pseudonymFor]),
      replyCounts(messagesToReturn.map((m) => m.id)),
      // A crew's room shows its members' photos; every other kind, none (SCRUM-812).
      crewMemberImages(chatGroup, [...pseudonymFor]),
      // Whether this crew answered each wave on the page.
      answeredWaves(chatGroup.crew_id, user.userId, messagesToReturn),
    ])

    /*
     * Every other person's id as their handle in this room, yours as yours
     * (SCRUM-371). The row spread below carried `user_id` and `deleted_by`
     * straight out of the table, beside `user.id` — so both are overridden,
     * not just the one the client reads.
     */
    const scope = roomScope(chatGroup)
    const idFor = (userId: string) => idForViewer(user.userId, scope, userId)

    /*
     * Whether you may write here now, so the composer knows a room is muted,
     * locked or closed without a second door read: the same answer, for every
     * kind of room, the POST below gives (`mayWriteToRoomFor`). An auto-mute
     * that has run its course is lifted first, as the POST does, so a screen
     * is never told "muted" about a room whose send would be accepted.
     */
    let writeStatus = membership.status as string
    if (writeStatus === "muted" && (await checkAndAutoUnmute(user.userId, chatGroupId))) writeStatus = "active"
    const writeDenial = mayWriteToRoomFor(chatGroup, { status: writeStatus, last_allowed_at: membership.last_allowed_at, admitted }, user.userId)

    return successResponse({
      status: chatGroup.status,
      write: {
        allowed: writeDenial === null,
        reason: writeDenial?.reason ?? null,
        reasonCode: writeDenial?.reason ?? null,
        // Who muted you, only while you are (`mutedByOf`).
        ...(writeDenial?.reason === "muted" && { mutedBy: await mutedByOf(membership.muted_by) }),
        message:
          writeDenial && writeDenial.reason !== "muted" && writeDenial.reason !== "banned" && writeDenial.reason !== "left" && writeDenial.reason !== "not_member"
            ? chatClosedMessage(writeDenial.reason)
            : null,
      },
      messages: messagesToReturn.map(({ poll, ...m }) => {
        const isHidden = m.moderation_status === "hidden"
        return {
          ...m,
          // The poll a `poll` message carries; absent on every other type.
          ...(m.type === "poll" ? { pollId: isHidden ? null : (poll?.id ?? null) } : {}),
          // A `crew_waved` line only: this crew has waved or liked back.
          ...(waveAnswers.has(m.id) ? { answered: waveAnswers.get(m.id) } : {}),
          _count: { replies: repliesByParent.get(m.id) ?? 0 },
          user_id: idFor(m.user_id),
          deleted_by: m.deleted_by && idFor(m.deleted_by),
          /*
           * Counts, not names. The spread above carries `reactions` straight
           * out of the row — `{ id, emoji, user_id }` per reaction — so this
           * route disclosed exactly who reacted to what, to everybody in the
           * room. `docs/CHAT.md:119`: "reactions show the count only, never
           * who". Overridden here rather than narrowed in the `select`, because
           * `user_id` is what `mine` is computed from.
           */
          reactions: isHidden ? [] : tallyReactions(m.reactions, user.userId),
          // Redact content for moderation-hidden messages; show placeholder
          content: isHidden ? null : m.content,
          moderation_hidden: isHidden,
          user: {
            id: idFor(m.user.id),
            name: roomSenderName(m, anonMap.get(m.user.id), chatGroup.event),
            image: crewImages.get(m.user.id) ?? null,
          },
          // No quote of somebody this reader's history hides: their handle and words would be back (SCRUM-1476).
          parent_message: m.parent_message && !keptApart.has(m.parent_message.user.id)
            ? (({ deleted_at, moderation_status, ...parent }) => {
                /*
                 * A quote of a message that was taken down shows neither its
                 * words nor its media. A reply sent in the second before the
                 * hide landed kept serving both, image signed, to the whole
                 * room (SCRUM-444).
                 */
                // Nor a quote of a wave this reader's hide keeps from them.
                const removed = deleted_at !== null || moderation_status === "hidden" || hiddenLines.has(parent.id)
                return {
                  ...parent,
                  content: removed ? null : parent.content,
                  metadata: removed ? null : parent.metadata,
                  moderation_hidden: removed,
                  user: {
                    id: idFor(parent.user.id),
                    name: roomSenderName(parent, anonMap.get(parent.user.id), chatGroup.event),
                  },
                }
              })(m.parent_message)
            : null,
        }
      }),
      pagination: {
        hasMore,
        nextCursor: hasMore ? messagesToReturn[0]?.id : null,
      },
    })
  } catch (error) {
    logger.error("Get chat messages error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to get messages")
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ chatGroupId: string }> }
) {
  try {
    const user = await getAuthenticatedUser(request)
    if (!user) {
      return unauthorizedResponse("Authentication required")
    }

    /*
     * 30 a minute per person, shared with the event-chat POST: two doors into
     * one table. This was keyed on the token's last 16 characters, which is its
     * signature, so every refresh or second phone was a fresh 30 (SCRUM-439).
     */
    const limited = await rateLimit(request, userLimit("write", "room-message", user.userId))
    if (limited) return limited

    const { chatGroupId } = await params

    if (!isUuid(chatGroupId)) {
      return errorResponse("Invalid chat group ID format", 400)
    }

    const body = await readJson(request)

    // Validate request body
    const validation = sendMessageSchema.safeParse(body)
    if (!validation.success) {
      return validationErrorResponse(validation.error)
    }

    const { content, type, parentId, clientId } = validation.data

    /*
     * A retry of a send that already landed: answered with the first write. Its
     * full copy reached the room by socket; the app matches the retry by id.
     */
    const replay = await replayRoomRetry(user.userId, clientId, chatGroupId)
    if (replay) return replay

    // Check if chat group exists and user is a member
    // The owner's door, for this room's kind alone (`withOwnerDoor`).
    const chatGroup = await withOwnerDoor(
      chatGroupId,
      user.userId,
      await db.chat_groups.findUnique({
        where: { id: chatGroupId },
        include: {
          members: {
            where: { user_id: user.userId },
          },
          // end_time decides the write window; without it this path had no idea
          // how long ago the event finished.
          // `start_time` joins it now that the room also has a floor. Selecting
          // only `end_time` would leave this path silently un-floored --
          // `chatWindowState` treats a missing start as "no lower bound", which
          // is the right default for old callers and the wrong one here.
          event: { select: { id: true, start_time: true, end_time: true, status: true, deleted_at: true, kind: true, ...broadcastAuthorSelect, ...checkInCount(user.userId) } },
        },
      })
    )

    if (!chatGroup) {
      return notFoundResponse("Chat group not found")
    }

    // Check if user is a member
    const membership = chatGroup.members[0]
    if (!membership) {
      // As the history read (SCRUM-1560).
      const eventId = await checkInDoorFor(user.userId, chatGroup)
      return eventId ? checkInRequiredResponse(eventId) : forbiddenResponse("You are not a member of this chat group")
    }
    /*
     * The owner's door before anything with a side effect: the auto-unmute
     * below writes, and must not run for somebody the room no longer admits
     * (a board post's ask that is not accepted, a post taken down).
     */
    const owner = roomOwnerDenial(chatGroup, user.userId)
    if (owner === "not_member") return forbiddenResponse("You are not a member of this chat group")
    if (owner === "hidden") return errorResponse(chatClosedMessage("hidden"), 403, ErrorCode.CHAT_CLOSED)
    // An event's room asks for a check-in or a host (D-064): `mayWriteToRoomFor` below says so in its order (a ban,
    // a mute, a closed window first).
    const admitted = await admittedTo(user.userId, chatGroup)

    // Check if user is muted or banned
    let effectiveStatus: string = membership.status
    if (membership.status === "muted") {
      // No auto-unmute write for somebody the room does not admit.
      if (!admitted) return checkInRequiredResponse(chatGroup.event?.id)
      // Check if the auto-mute window has expired (1 hour)
      const wasUnmuted = await checkAndAutoUnmute(user.userId, chatGroupId)
      if (wasUnmuted) effectiveStatus = "active"
      if (!wasUnmuted) {
        return mutedRefusalResponse(membership)
      }
      // User was auto-unmuted, proceed with sending
    }
    /*
     * One rule for whether this member may write — shared with the other write
     * path. See `mayWriteToRoom`.
     *
     * The check-out cutoff that used to sit here is gone. It read
     * `last_allowed_at`, which check-out sets to `now`, so leaving the venue
     * revoked exactly the access the 24-hour window exists to grant. Membership
     * is an attendance record; attendance does not expire when you walk out of
     * the building.
     *
     * The mute is resolved first because auto-unmute is a side-effecting
     * recovery, not a predicate — `mayWriteToRoom` sees the status it leaves
     * behind.
     */
    const denial = mayWriteToRoomFor(
      chatGroup,
      { status: effectiveStatus, last_allowed_at: membership.last_allowed_at, admitted },
      user.userId
    )
    if (denial) {
      if (denial.reason === "check_in_required") return checkInRequiredResponse(chatGroup.event?.id)
      if (denial.reason === "not_member") {
        return errorResponse("You are not a member of this chat group", 403, undefined, denial.reason)
      }
      if (denial.reason === "banned") {
        return errorResponse(bannedRefusal(membership), 403, ErrorCode.USER_BANNED, denial.reason)
      }
      if (denial.reason === "muted") {
        return mutedRefusalResponse(membership, denial.reason)
      }
      if (denial.reason === "left") {
        return errorResponse(LEFT_ROOM_MESSAGE, 403, ErrorCode.LEFT_ROOM, denial.reason)
      }
      return errorResponse(
        chatClosedMessage(denial.reason),
        403,
        denial.reason === "locked" ? ErrorCode.CHAT_LOCKED : denial.reason === "not_live" ? ErrorCode.NOT_LIVE : ErrorCode.CHAT_CLOSED,
        denial.reason
      )
    }

    // If replying, verify parent message exists in this group
    let parentAuthorId: string | null = null
    if (parentId) {
      const parentMessage = await db.chat_messages.findFirst({
        where: {
          id: parentId,
          chat_group_id: chatGroupId,
          deleted_at: null,
        },
      })

      if (!parentMessage) {
        return errorResponse("Parent message not found", 400)
      }
      parentAuthorId = parentMessage.user_id
    }

    // Spam check (sync — block before saving)
    const spamResult = await checkSpam(user.userId, chatGroupId, content)
    if (spamResult && spamResult.action === "hide") {
      return spamBlockedResponse(
        spamResult.message || "Message blocked as spam. Please slow down.",
        spamResult.retryAfter,
        spamResult.reasonCode
      )
    }

    // --- Pre-save moderation: keywords and contact details (sync, <1ms) ---
    const { hide: preSave, keyword } = preSaveCheck(content)
    if (preSave) {
      // Save the message but immediately mark it as hidden
      let message
      try {
        message = await db.chat_messages.create({
        data: {
          chat_group_id: chatGroupId,
          user_id: user.userId,
          content,
          type,
          parent_id: parentId || null,
          ...(clientId && { client_id: clientId }),
          moderation_status: "hidden",
          deleted_at: new Date(),
        },
      })
      } catch (error) {
        // A concurrent retry with the same clientId wrote it first.
        const raced = clientId && (error as { code?: string }).code === "P2002" ? await findRoomSend(user.userId, clientId) : null
        if (!raced) throw error
        return answerRoomRetry(raced, chatGroupId)
      }
      // Flag for review and, for a slur or a line the model judges abusive,
      // count toward an auto-mute (`recordHide`, fire-and-forget). The flag first: the count reads
      // flags, and run side by side it missed this message's own, so the mute
      // landed on the fourth hidden message instead of the third (SCRUM-483).
      void recordHide(message.id, chatGroupId, user.userId, content, preSave)
      // Return success to sender but message is already hidden — never emitted to others
      return successResponse({
        id: message.id,
        type: message.type,
        content: null,
        moderation_hidden: true,
        createdAt: message.created_at.toISOString(),
      })
    }

    /*
     * Everything that does not wait on the write starts now, beside it: the
     * OpenAI check (~95% of a send's server time, a ~300 ms floor Singapore to
     * the US — keep-alive was measured and does not help), who this sender is
     * kept apart from, and the names the response and the emit use. The check
     * is still raced and still finishes, or times out at 1 s, before anything
     * is emitted; it just no longer starts after the insert. `pendingText`
     * never rejects; the other two are marked handled here because a hide below
     * returns without reading them, and are awaited where they are used.
     */
    /*
     * OpenAI is known to be down and this is a big room: refuse before writing
     * anything (moderation-degraded policy; `lib/moderation/degraded-room.ts`).
     */
    const roomEventId = chatGroup.kind === "event" ? chatGroup.event_id : null
    const refusedWhileDown = await refuseBigRoomWhileDown(roomEventId)
    if (refusedWhileDown) return refusedWhileDown

    const timing = raceTiming("group")
    const pendingText = textCheckFor(user.userId, content)
    const blocked = keptApartFrom(user.userId)
    const namesPending = namesInRoom(chatGroup, parentAuthorId ? [user.userId, parentAuthorId] : [user.userId])
    blocked.catch(() => undefined)
    namesPending.catch(() => undefined)

    /*
     * Contact details are detected by `moderateMessage`, not here.
     *
     * This route used to run `checkContactInfo` itself, and
     * `events/[eventId]/chat` did not — so the event room, the surface this
     * product is actually about, never detected a phone number or a handle.
     * The check now lives in the pipeline, which both routes call and a third
     * one cannot forget.
     *
     * It flags rather than refusing. Taking a conversation off-platform is
     * where there is no block, no report and no record, so a moderator should
     * see the pattern — refusing would teach the sender the boundary and cost
     * the visibility, and the next attempt would be spelled out with no flag
     * behind it. The client shows its warning before sending, from the same
     * module, so what a sender was told and what a moderator sees agree.
     */
    // Create the message
    let message
    try {
    message = await db.chat_messages.create({
      data: {
        chat_group_id: chatGroupId,
        user_id: user.userId,
        content,
        type,
        parent_id: parentId || null,
        ...(clientId && { client_id: clientId }),
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            image: true,
          },
        },
        parent_message: {
          select: {
            id: true,
            type: true,
            metadata: true,
            content: true,
            user: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    })
    } catch (error) {
      // Two sends with one clientId raced; the other wrote it first.
      const raced =
        clientId && (error as { code?: string }).code === "P2002" ? await findRoomSend(user.userId, clientId) : null
      if (!raced) throw error
      return answerRoomRetry(raced, chatGroupId)
    }

    /*
     * Recorded here, not at the top, because a flag needs a message id -- and
     * recorded before any of the hide paths below can early-return, so a
     * message that is both hidden and full of contact details still carries
     * both signals into review.
     */
    /*
     * Did anybody actually look at this message?
     *
     * Only the inline text check can answer yes. Anything it failed to examine
     * goes to the async pipeline, which records its own outcome -- so `clean`
     * is written here only when this request examined the content itself and
     * found nothing. A room message is words only (R9, SCRUM-626).
     */
    let examinedInline = false
    let flaggedInline = false

    // --- Pre-emit moderation: OpenAI check with 1s timeout ---
    // Race the OpenAI text check (started beside the write) against 1 s. Without a
    // verdict by then, an event room with more than `BIG_ROOM_HERE_COUNT` people
    // here waits for it or refuses (`verdictForBigRoom`; a missing key never
    // waits); any other room emits now, and `moderateMessage` finishes the check,
    // removing the message if it must (`hideMessage`).
    try {
      /*
       * The loser of this race used to keep its timer alive: `Promise.race`
       * settles on the first result and abandons the rest, but a pending
       * `setTimeout` is a live handle the event loop still holds. One per
       * message, for a second each — harmless at rest, and exactly the kind of
       * thing that stops being harmless under load.
       */
      let timeoutHandle: NodeJS.Timeout | undefined
      /*
       * The timeout is a *reason*, not a verdict.
       *
       * This resolved to `null`, which was the same value the check returns
       * for clean content -- and for a missing API key, and for an API error.
       * Four facts in one value, and the code below then wrote
       * `moderation_status: "clean"` for all of them.
       */
      const raced = await Promise.race([
        pendingText,
        new Promise<ModerationCheck>((resolve) => {
          timeoutHandle = setTimeout(() => resolve(notChecked("timeout")), 1000)
        }),
      ]).finally(() => clearTimeout(timeoutHandle))
      /*
       * No verdict in a big room: wait for the call in flight, and if it still
       * has none, take the row back and refuse. Nothing has been emitted.
       */
      timing.raced(raced)
      const outcome = await verdictForBigRoom(roomEventId, message.id, raced, pendingText, timing.late)
      timing.log(pendingText)
      if (outcome.kind === "refuse") return discardAndRefuse(message.id)
      if (outcome.kind === "removed") {
        // Deleted during the wait by somebody else: never emitted, answered as removed.
        return successResponse({
          id: message.id,
          type: message.type,
          content: null,
          moderation_hidden: true,
          createdAt: message.created_at.toISOString(),
        })
      }
      const openaiCheck = outcome.check
      examinedInline = openaiCheck.checked
      const openaiResult = openaiCheck.checked ? openaiCheck.result : null
      if (openaiResult && openaiResult.action === "hide") {
        // Hide immediately — never broadcast to other users
        await hideMessage(message.id, chatGroupId, user.userId, openaiResult)
        await flagForReview(message.id, chatGroupId, user.userId, openaiResult)
        void checkAndAutoMute(user.userId, chatGroupId)
        return successResponse({
          id: message.id,
          type: message.type,
          content: null,
          moderation_hidden: true,
          createdAt: message.created_at.toISOString(),
        })
      }
      // Delivered, and recorded for review: the model's flag and a keyword one.
      const flags = examinedInline ? inlineFlags(openaiResult, keyword) : []
      flaggedInline = flags.length > 0
      for (const flag of flags) void flagForReview(message.id, chatGroupId, user.userId, flag)
      /*
       * Anything the inline check did not examine goes to the full pipeline,
       * which owns the verdict and will record `unchecked` if it cannot get
       * one either.
       *
       * The `content.length > 5` guard is gone. It meant a short message that
       * timed out was examined by nobody and then recorded as clean, and short
       * messages are not a category that needs less moderation -- a slur is
       * five characters.
       */
      if (!examinedInline) {
        // The check already in flight is the pipeline's text check: one call per message.
        void moderateMessage(message.id, content, type, user.userId, chatGroupId, undefined, pendingText)
      }
    } catch {
      // OpenAI failed — fall back to async moderation
      timing.raced()
      timing.log()
      void moderateMessage(message.id, content, type, user.userId, chatGroupId, undefined, pendingText)
    }

    /*
     * Clean means somebody looked and found nothing.
     *
     * This wrote `clean` unconditionally -- including when the block above had
     * just handed the message to the async pipeline because the model was
     * unreachable or timed out. So the inline write RACED the pipeline's
     * verdict, and being the later write it could overwrite a `flagged` with a
     * `clean`.
     *
     * Now it only claims the verdict it actually has. Everything else is the
     * pipeline's to record, including `unchecked`.
     */
    if (
      examinedInline &&
      !flaggedInline &&
      (!message.moderation_status || message.moderation_status === "pending")
    ) {
      void db.chat_messages
        .update({
          where: { id: message.id },
          data: { moderation_status: "clean" },
        })
        .catch((err: unknown) =>
          // Best-effort: a failure here leaves the message pending for the
          // sweeper rather than failing the send.
          logger.warn("Failed to record moderation outcome", {
            context: "group chat message",
            error: err instanceof Error ? err.message : String(err),
          })
        )
    }

    /*
     * Update chat group's last_message_at — here, after every hide above has
     * returned: a hidden message must not bump the room. Beside it, the names
     * started with the write.
     *
     * The sender and the quoted author by the names this room gives them — a
     * pseudonym, or a first name in a crew's room (`namesInRoom`) — for the
     * socket emit, the push and the response alike.
     */
    const quoted = message.parent_message
    const [, names] = await Promise.all([
      db.chat_groups.update({
        where: { id: chatGroupId },
        data: { last_message_at: new Date() },
      }),
      namesPending,
    ])
    const senderAnonName = names.get(user.userId) ?? "Attendee"

    /*
     * Socket then push, block-filtered, in `lib/room-delivery.ts`.
     *
     * Shared with the event-chat POST, which persisted a message and stopped --
     * no emit, no push -- so a message sent from that screen was invisible to
     * anyone who already had the room open. Two write paths into one table, and
     * only one of them delivered.
     *
     * Awaited: it never throws, and the emit has gone out when it returns. A
     * reply's push is NOT waited for: it runs on after this (`pushed`), as
     * nothing about the 201 depends on it. Awaiting it held the sender ~230-260
     * ms for an Expo round trip. It does not put the room's copy ahead of the
     * 201 either way — the emit inside is fire-and-forget (`void toChatRoom`),
     * and across two connections, or the Redis adapter, arrival order is not
     * ours to promise. The app takes the echo on either side of its response
     * (SCRUM-440).
     */
    await deliverToRoom({
      chatGroupId,
      scope: roomScope(chatGroup),
      groupName: chatGroup.name,
      senderId: user.userId,
      senderAnonName,
      message,
      preview: previewFor(type, content),
      blocked,
      parentAuthorId: message.parent_message?.user.id ?? (message.parent_id ? undefined : null),
    })

    /*
     * The quoted author by their own name in this room (`names`, above). This
     * once labelled them with the SENDER's pseudonym — reply to Cosmic Panda
     * as Quiet Otter and the response said Quiet Otter had written the quote —
     * which the history GET, reading the author's own row, then contradicted.
     */

    // Return anonymized response. The sender's own id stays real; the quoted
    // author's is their handle in this room (SCRUM-371).
    return successResponse({
      ...message,
      user: {
        id: message.user.id,
        name: senderAnonName,
        image: null,
      },
      parent_message: quoted
        ? {
            ...quoted,
            user: {
              id: idForViewer(user.userId, roomScope(chatGroup), quoted.user.id),
              name: roomSenderName(quoted, names.get(quoted.user.id), chatGroup.event),
            },
          }
        : null,
    }, 201)
  } catch (error) {
    logger.error("Send message error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to send message")
  }
}
