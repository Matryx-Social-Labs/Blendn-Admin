import { logger } from "@/lib/logger"
import { errorResponse } from "@/lib/api-response"
import { NextRequest, NextResponse } from "next/server"
import { getAuth } from "@/lib/auth"
import { db } from "@/lib/db"
import { eventPermissions } from "@/lib/rbac"
import { actorFor } from "@/lib/org-membership"
import { auditLog } from "@/lib/audit-log"
import { emitChatMemberBanned, emitChatMemberMuted } from "@/lib/socket-server"
import { mutedByRole } from "@/lib/moderation/actions"
import { readJson, isUuid } from "@/lib/api-input"
import { roomMemberFromRef, userIdFromRef } from "@/lib/room-handle"

interface RouteContext {
  params: Promise<{ id: string; userId: string }>
}

export async function PATCH(request: NextRequest, { params }: RouteContext) {
  try {
    const session = await getAuth()
    if (!session?.user) return errorResponse("Unauthorized", 401)

    const { id: eventId, userId: ref } = await params
    if (!isUuid(eventId)) return errorResponse("Invalid event ID format", 400)
    /*
     * A host names a person by the handle this room showed them, never by an
     * account id (SCRUM-517): a raw id, another room's handle or a forged one
     * is nobody here, and answers as an unknown member. The admin, who reads
     * real ids, may send either.
     */
    const targetUserId =
      session.user.role === "app_admin" ? userIdFromRef(ref) : roomMemberFromRef(eventId, ref, session.user.id)
    const { action } = ((await readJson(request)) ?? {}) as { action: "ban" | "unban" | "mute" | "unmute" }

    if (!["ban", "unban", "mute", "unmute"].includes(action)) {
      return errorResponse("Invalid action. Must be ban, unban, mute, or unmute.", 400)
    }

    const event = await db.events.findUnique({
      where: { id: eventId, deleted_at: null },
      select: { kind: true, organizer_org_id: true, start_time: true, venue: { select: { owner_org_id: true, claimed_at: true } }, chat_group: { select: { id: true, status: true } } },
    })
    if (!event) return errorResponse("Not found", 404)
    if (!eventPermissions(await actorFor(session.user), event).canOperate) {
      return errorResponse("Forbidden", 403)
    }
    if (!event.chat_group) return errorResponse("No chat group", 404)

    /*
     * A room admin (the host, or a colleague holding the room) is not
     * moderated here. The Members list offered Mute and Ban on the host's own
     * row, and this updated any member once `canOperate` passed, so a host
     * could lock themselves or a colleague out of their own room (SCRUM-466).
     */
    const target = targetUserId
      ? await db.chat_group_members.findUnique({
          where: { chat_group_id_user_id: { chat_group_id: event.chat_group.id, user_id: targetUserId } },
          select: { role: true, left_at: true, status: true },
        })
      : null
    if (!targetUserId || !target) return errorResponse("Not a member of this room", 404)
    if (target.role === "admin") return errorResponse("The host can't be muted or banned in their own room", 409)

    /*
     * Unban and unmute put the member back as they were, and a ban or mute
     * overwrites `left` (SCRUM-522): somebody who left by choice (`left_at`) or
     * whose room has ended is `left` again, not `active` in a room they are
     * not in. Only a live room and a member who never left come back `active`.
     */
    const back =
      target.left_at !== null || target.status === "left" || event.chat_group.status === "archived" ? ("left" as const) : ("active" as const)
    const statusMap = {
      ban: "banned" as const,
      unban: back,
      mute: "muted" as const,
      unmute: back,
    }

    await db.chat_group_members.update({
      where: {
        chat_group_id_user_id: {
          chat_group_id: event.chat_group.id,
          user_id: targetUserId,
        },
      },
      data: {
        status: statusMap[action],
        /*
         * Three outcomes per pair, and `undefined` was carrying one of them.
         *
         * ban   -> set the timestamp and the actor
         * unban -> null them, which is a real write and must not be skipped
         * mute/unmute -> leave the ban columns entirely alone
         *
         * As a spread the third case is an absent key rather than an undefined
         * value, which is what `strictUndefinedChecks` requires and what the
         * `??` idiom could not express.
         */
        ...(action === "ban"
          ? { banned_at: new Date(), banned_by: session.user.id }
          : action === "unban"
            ? { banned_at: null, banned_by: null }
            : {}),
        /*
         * A mute records who applied it, exactly as a ban does.
         *
         * `muted_by` was the missing half. `checkAndAutoUnmute` clears any
         * `muted` status from a member with fewer than three auto-hide flags in
         * the last hour, and an organiser-applied mute has **zero** -- so
         * `0 < 3` held and the mute lifted itself on the muted person's next
         * message. The moderator watched the action succeed and it undid itself.
         */
        ...(action === "mute"
          ? { muted_at: new Date(), muted_by: session.user.id }
          : action === "unmute"
            ? { muted_at: null, muted_by: null }
            : {}),
      },
    })

    if (action === "ban" || action === "unban") {
      emitChatMemberBanned(event.chat_group.id, targetUserId, action === "ban", eventId)
    }
    if (action === "mute" || action === "unmute") {
      emitChatMemberMuted(
        event.chat_group.id,
        targetUserId,
        action === "mute",
        "Muted by admin",
        eventId,
        action === "mute" ? mutedByRole(session.user.role) : undefined
      )
    }

    // The trail the schema promises beside `banned_by` / `muted_by` — a
    // mute from the dashboard left no audit row at all. Fire-and-forget, as
    // every other admin action here.
    auditLog({
      userId: session.user.id,
      action: `chat.member_${action}`,
      resource: "chat_group_member",
      resourceId: targetUserId,
      details: { eventId, chatGroupId: event.chat_group.id },
    })

    return NextResponse.json({ success: true, action, status: statusMap[action] })
  } catch (err) {
    logger.error("Ban member error", { error: err instanceof Error ? err.message : String(err) })
    return errorResponse("Internal Server Error", 500)
  }
}
