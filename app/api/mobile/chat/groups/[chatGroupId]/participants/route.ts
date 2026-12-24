import { logger } from "@/lib/logger"
import { firstName } from "@/lib/conversation-identity"
import { NextRequest } from "next/server"
import { db } from "@/lib/db"
import { getAuthenticatedUser } from "@/lib/mobile-auth"
import { keptApartIn } from "@/lib/conversations"
import { checkInCount, NOT_LIVE_MESSAGE } from "@/lib/chat-window"
import { checkInDoorFor } from "@/lib/event-access"
import { admittedTo, ownerRoster, withOwnerDoor, roomReadDenialFor, roomScope } from "@/lib/room-kind"
import { bannedRefusal } from "@/lib/moderation/actions"
import { idForViewer } from "@/lib/room-handle"
import { hiddenInRooms, REACHABLE } from "@/lib/room-people"
import { crewMemberImages, namesInRoom, visibleInRoom } from "@/lib/identity"
import {
  successResponse,
  unauthorizedResponse,
  notFoundResponse,
  errorResponse,
  serverErrorResponse,
  ErrorCode,
  checkInRequiredResponse,
} from "@/lib/api-response"
import { isUuid } from "@/lib/api-input"
import { boundedInt } from "@/lib/pagination"
import { hereNowWhere } from "@/lib/event-kind"

interface RouteParams {
  params: Promise<{ chatGroupId: string }>
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const authUser = await getAuthenticatedUser(request)
    if (!authUser) {
      return unauthorizedResponse("Invalid or expired token")
    }

    const { chatGroupId } = await params

    if (!isUuid(chatGroupId)) {
      return errorResponse("Invalid chat group ID format", 400)
    }

    // Parse pagination params
    const searchParams = request.nextUrl.searchParams
    const limit = boundedInt(searchParams.get("limit"), 50, 1, 100)
    const offset = boundedInt(searchParams.get("offset"), 0, 0, Number.MAX_SAFE_INTEGER)

    // Check if chat group exists
    const found = await db.chat_groups.findUnique({
      where: { id: chatGroupId, deleted_at: null },
      select: {
        id: true,
        kind: true,
        event_id: true,
        event: { select: { id: true, status: true, deleted_at: true, kind: true, start_time: true, end_time: true, ...checkInCount(authUser.userId) } },
      },
    })
    // The owner's door, for this room's kind alone (`withOwnerDoor`).
    const chatGroup = await withOwnerDoor(chatGroupId, authUser.userId, found)

    if (!chatGroup) {
      return notFoundResponse("Chat group not found")
    }

    // Verify user is a member of the chat group
    const membership = await db.chat_group_members.findUnique({
      where: {
        chat_group_id_user_id: {
          chat_group_id: chatGroupId,
          user_id: authUser.userId,
        },
      },
    })

    // The roster is part of reading the room; same rule (SCRUM-205), every kind (F8).
    // An event's room asks for a check-in or a host (D-064). Only asked of a member.
    const mayEnter = membership ? await admittedTo(authUser.userId, chatGroup) : false
    const denial = roomReadDenialFor(chatGroup, membership && { ...membership, admitted: mayEnter }, authUser.userId)
    if (denial === "hidden") return notFoundResponse("Chat group not found")
    if (denial === "not_member") {
      // As the history read (SCRUM-1560).
      const eventId = membership ? null : await checkInDoorFor(authUser.userId, chatGroup)
      return eventId ? checkInRequiredResponse(eventId) : errorResponse("You are not a member of this chat group", 403)
    }
    if (denial === "banned") return errorResponse(bannedRefusal(membership!), 403, ErrorCode.USER_BANNED)
    if (denial === "not_live") return errorResponse(NOT_LIVE_MESSAGE, 403, ErrorCode.NOT_LIVE)
    if (denial === "check_in_required") return checkInRequiredResponse(chatGroup.event?.id)

    /*
     * A block is a safety promise, not a mute.
     *
     * The room-message work applied that to history, to the socket and to the
     * push fan-out, and stopped short of the member list — which is the one
     * screen that answers "is he in this room". Somebody who blocked their
     * harasser could still be handed a roster containing them, and could still
     * count them.
     *
     * Both directions, so it holds whichever way the block runs, and applied to
     * the count as well as the page: a filtered list under an unfiltered total
     * says "50 members" over 49 rows, which is its own quiet tell.
     */
    /*
     * An EVENT room's list is the roster's and the deck's (D24, SCRUM-1386): the
     * one list (`hiddenInRooms`) — blocks, closed pairs, the people the viewer
     * reported, friends — and "Show online status" off is "counted, not listed"
     * (SCRUM-141). Anything less and this list minus the deck names the person
     * the viewer unmatched or reported. Other kinds keep `keptApartIn` (blocks,
     * closed pairs, the reported: SCRUM-1476), without the friends: a crew's
     * members ARE friends, and its room is named.
     */
    const hidden =
      chatGroup.kind === "event" ? [...(await hiddenInRooms(authUser.userId))] : await keptApartIn(authUser.userId)
    /*
     * In a room that is not an event's, only the people its owner admits: a
     * member row is not membership there (F8). Null for an event's room.
     */
    const admitted = await ownerRoster(chatGroupId)

    /*
     * An event's room lists who is IN it: here now (`hereNowWhere`, the
     * headcount's own predicate: a guest silent for 30 minutes is "here
     * earlier" and not listed, D-065), and its hosts whether or not they are.
     * A member row outlives the check-in — checkout and expiry close the
     * window and leave the row `active` — so the list said "In the room" over everybody
     * who had ever been in (RC drive 3: 450 listed from 515 members, 483 here).
     * At a venue day, only while the window is open (as the roster): an ended
     * window the sweeper has not reached is not in the room (SCRUM-915).
     */
    const insideNow =
      chatGroup.kind === "event" && chatGroup.event_id
        ? [{ OR: [{ role: { not: "member" as const } }, { user: { event_check_ins: { some: { event_id: chatGroup.event_id, kind: "attendee" as const, ...hereNowWhere() } } } }] }]
        : []
    const visibleMembers = {
      chat_group_id: chatGroupId,
      status: "active" as const,
      ...(hidden.length > 0 && { user_id: { notIn: hidden } }),
      // Under AND, so neither replaces the block filter's `user_id` above.
      AND: [...(admitted ? [{ user_id: { in: [...admitted] } }] : []), ...insideNow],
      user: {
        ...REACHABLE,
        // Show online status off: in the room, counted in the headcount, listed nowhere.
        ...(chatGroup.kind === "event" && { OR: [{ profile: { is: null } }, { profile: { show_online: true } }] }),
      },
    }

    // Get total count
    const totalCount = await db.chat_group_members.count({
      where: visibleMembers,
    })

    // Fetch participants with user info
    const members = await db.chat_group_members.findMany({
      where: visibleMembers,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            image: true,
            profile: { select: { photos: true } },
          },
        },
      },
      orderBy: [{ role: "asc" }, { joined_at: "asc" }, { id: "asc" }],
      skip: offset,
      take: limit,
    })

    const scope = roomScope(chatGroup)
    // A crew's room names its members (first names), a Blend's by tonight's
    // pseudonyms; an event's room by the pseudonym on the row (`namesInRoom`).
    const names =
      chatGroup.kind !== "event" ? await namesInRoom(chatGroup, members.map((m) => m.user.id)) : null
    const images = await crewMemberImages(chatGroup, members.map((m) => m.user.id))
    /*
     * An event's room names who the roster names (SCRUM-629): somebody the
     * viewer may recognise in this room (`visibleInRoom`: they revealed here, or
     * a friend who allows it) and yourself, with the photo the roster shows.
     * Everyone else stays the pseudonym on the row with no photo. Room info and
     * the Room cannot disagree about a person because both ask the same function.
     */
    const recognised =
      chatGroup.kind === "event" && chatGroup.event_id
        ? await visibleInRoom(authUser.userId, chatGroup.event_id, members.map((m) => m.user.id))
        : new Set<string>()
    return successResponse({
      participants: members.map((m) => {
        const shown = recognised.has(m.user.id) && m.user.name
        return {
          // Yours real; everyone else's as their handle in this room (SCRUM-371).
          userId: idForViewer(authUser.userId, scope, m.user.id),
          name: shown ? firstName(shown) : names?.get(m.user.id) ?? (m.anonymous_name || "Attendee"),
          avatar: shown ? (m.user.profile?.photos?.[0] ?? null) : (images.get(m.user.id) ?? null),
          role: m.role,
          status: m.status,
          joinedAt: m.joined_at,
        }
      }),
      totalCount,
    })
  } catch (error) {
    logger.error("Get chat participants error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to get participants")
  }
}
