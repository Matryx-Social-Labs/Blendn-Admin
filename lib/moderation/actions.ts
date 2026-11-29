import { logger } from "../logger"
import { db } from "../db"
import { emitChatMessageHidden, emitChatMemberMuted } from "../socket-server"
import { AUTO_MUTE_HIDDEN_COUNT, AUTO_MUTE_WINDOW_MS, SWEAR_LINE_STRIKE_SCORE, UNJUDGED_KEY } from "./config"
import type { ModerationResult, MutedBy } from "./types"

/**
 * Hide a message: set moderation_status, soft-delete, and notify via socket.
 * The socket event includes userId so the client can show a "message removed"
 * placeholder to the sender instead of silently deleting it.
 */
export async function hideMessage(
  messageId: string,
  chatGroupId: string,
  userId: string,
  result: ModerationResult
): Promise<void> {
  try {
    await db.chat_messages.update({
      where: { id: messageId },
      data: {
        moderation_status: "hidden",
        deleted_at: new Date(),
      },
    })

    emitChatMessageHidden(chatGroupId, messageId, userId)

    logger.info("Message auto-hidden", {
      messageId,
      chatGroupId,
      userId,
      source: result.source,
      confidence: result.confidence,
    })
  } catch (error) {
    logger.error("Failed to hide message", { messageId, error: String(error) })
  }
}

/**
 * Create a moderation flag record for human review. `messageStatus: false`
 * records the flag only, for a line already hidden whose status must stay
 * `hidden` (`recordHide`). Whether the flag was written; never throws.
 */
export async function flagForReview(
  messageId: string,
  chatGroupId: string,
  userId: string,
  result: ModerationResult,
  { messageStatus = true }: { messageStatus?: boolean } = {}
): Promise<boolean> {
  try {
    const flag = db.moderation_flags.create({
      data: {
        message_id: messageId,
        chat_group_id: chatGroupId,
        user_id: userId,
        source: mapSource(result.source),
        categories: result.categories,
        confidence: result.confidence,
        auto_action: result.action === "hide" ? "hidden" : "none",
      },
    })
    if (!messageStatus) {
      await flag
    } else {
      await db.$transaction([
        flag,
        db.chat_messages.update({
          where: { id: messageId },
          data: {
            moderation_status: result.action === "hide" ? "hidden" : "flagged",
          },
        }),
      ])
    }

    logger.info("Message flagged for review", {
      messageId,
      chatGroupId,
      source: result.source,
      confidence: result.confidence,
    })
    return true
  } catch (error) {
    logger.error("Failed to flag message", { messageId, error: String(error) })
    return false
  }
}

/**
 * The model has judged a hidden line: its flag loses `UNJUDGED_KEY`
 * (`recordHide`). A failure leaves the key, so the line stays with the lines
 * the staff alert names as not judged. Never throws.
 */
export async function markJudged(messageId: string): Promise<void> {
  try {
    await db.$executeRaw`
      UPDATE moderation_flags
         SET categories = categories - ${UNJUDGED_KEY}::text
       WHERE message_id = ${messageId}::uuid
         AND jsonb_typeof(categories) = 'object'
         AND categories ? ${UNJUDGED_KEY}::text`
  } catch (error) {
    logger.error("Failed to mark a hidden line judged", { messageId, error: String(error) })
  }
}

/**
 * Hidden messages in the mute window that count toward a mute: abuse, not
 * contact details (SCRUM-485), and not a swear word or a threat phrase the
 * keyword list hid (D-052a, SCRUM-1559): a flag whose only categories are
 * `profanity` and `threat` (`checkKeywords`; a slur is `slur`) is left out the
 * same way, and so is `UNJUDGED_KEY` beside them. The
 * model's own `hide` on such a line is a flag of its own and counts
 * (`recordHide` in `index.ts`), except as the last paragraph says.
 *
 * `preSaveCheck` says sharing your own number is not a reason to silence
 * somebody (`autoMute: false`), but the count that decides the NEXT mute read
 * every hidden flag, so three shared numbers and then one abusive message muted
 * a person on their first abusive message. A flag whose categories are all
 * `contact_*` (`checkContactInfo`), `profanity` or `threat` is left out; a hide that
 * carries one of those AND anything else counts. Raw SQL because a JSON key-prefix test is
 * not a Prisma filter, and `categories` is NOT NULL so the negation cannot lose
 * a row to NULL.
 *
 * A line hidden for a listed swear word (its keyword flag is `profanity` only),
 * which the model scores as `harassment` and nothing else below
 * `SWEAR_LINE_STRIKE_SCORE`, is hidden and flagged and is not a strike: the
 * model's flag on it is left out. A second category, a higher score, a slur, a
 * threat phrase beside the word (its keyword flag is then not `profanity` only),
 * or a line no swear word hid counts as before.
 */
async function abuseHiddenCount(userId: string, chatGroupId: string, since: Date): Promise<number> {
  const [row] = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n
      FROM moderation_flags f
     WHERE f.user_id = ${userId}
       AND f.chat_group_id = ${chatGroupId}::uuid
       AND f.auto_action = 'hidden'
       AND f.created_at >= ${since}
       AND NOT COALESCE(
         CASE WHEN jsonb_typeof(f.categories) = 'object' AND f.categories <> '{}'::jsonb
           THEN NOT EXISTS (SELECT 1 FROM jsonb_object_keys(f.categories) k
                             WHERE left(k, 8) <> 'contact_' AND k <> 'profanity' AND k <> 'threat' AND k <> ${UNJUDGED_KEY})
         END,
         false
       )
       AND NOT (
         f.source = 'auto_text'
         AND f.categories = jsonb_build_object('harassment', f.categories -> 'harassment')
         AND f.confidence < ${SWEAR_LINE_STRIKE_SCORE}
         AND EXISTS (
           SELECT 1 FROM moderation_flags k
            WHERE k.message_id = f.message_id
              AND k.source = 'auto_keyword'
              AND k.auto_action = 'hidden'
              AND k.categories ? 'profanity'
              AND CASE WHEN jsonb_typeof(k.categories) = 'object'
                    THEN k.categories - 'profanity' - ${UNJUDGED_KEY}::text = '{}'::jsonb END
         )
       )`
  return row?.n ?? 0
}

/**
 * Check if a user should be auto-muted (3+ hidden abusive messages in the last hour)
 * and apply mute if so.
 */
export async function checkAndAutoMute(
  userId: string,
  chatGroupId: string
): Promise<void> {
  try {
    const windowStart = new Date(Date.now() - AUTO_MUTE_WINDOW_MS)

    const hiddenCount = await abuseHiddenCount(userId, chatGroupId, windowStart)

    if (hiddenCount >= AUTO_MUTE_HIDDEN_COUNT) {
      const { count } = await db.chat_group_members.updateMany({
        where: {
          chat_group_id: chatGroupId,
          user_id: userId,
          // Only an active member: a host's mute or ban that landed first stays the host's.
          status: "active",
        },
        data: {
          status: "muted",
          muted_at: new Date(),
          // Null on purpose: null means automatic, and only an automatic mute
          // may be lifted by the timer below.
          muted_by: null,
        },
      })
      if (count === 0) {
        logger.info("Auto-mute skipped: member not active", { userId, chatGroupId, hiddenCount })
        return
      }

      emitChatMemberMuted(
        chatGroupId,
        userId,
        true,
        "Auto-muted due to repeated policy violations",
        undefined,
        await mutedByOf(null)
      )

      logger.warn("User auto-muted due to repeated violations", {
        userId,
        chatGroupId,
        hiddenCount,
      })
    }
  } catch (error) {
    logger.error("Failed to check/apply auto-mute", {
      userId,
      chatGroupId,
      error: String(error),
    })
  }
}

/**
 * Record what the pipeline actually did, which is not always what it found.
 *
 * `markClean` wrote `"clean"` for every message that reached the end of the
 * pipeline, including every message the model never saw -- no API key, an API
 * error, or a timeout in the inline path's race. `OPENAI_API_KEY` was optional
 * everywhere (production requires it at boot since SCRUM-1159), so the ordinary
 * deployment recorded every message as moderated by a moderator that was never
 * called.
 *
 * `unchecked` is not a failure state to be hidden. It is the signal that the
 * pipeline is degraded, and it is rendered as a count on the moderation screen
 * -- which is the difference between a moderator knowing the model is down and a
 * moderator believing the room is quiet. R13.
 *
 * The message is delivered either way. Refusing to send because a third-party
 * API is unavailable is its own harm, and the deterministic checks (keyword,
 * spam, contact-info) have already run and cannot fail open.
 */
export async function recordExamined(messageId: string, examined: boolean): Promise<void> {
  try {
    await db.chat_messages.update({
      where: { id: messageId },
      data: { moderation_status: examined ? "clean" : "unchecked" },
    })
  } catch (error) {
    logger.error("Failed to record moderation outcome", { messageId, examined, error: String(error) })
  }
}

/**
 * Check if an **automatic** mute should have expired.
 *
 * Auto-mutes last for AUTO_MUTE_WINDOW_MS (1 hour). If fewer than three abusive
 * hides (`abuseHiddenCount`) remain inside that window, unmute them.
 *
 * ## Only automatic mutes
 *
 * This cleared *any* `muted` status from anyone with fewer than three recent
 * auto-hide flags. An organiser-applied mute has **zero** flags, so `0 < 3` was
 * true and the mute evaporated on the muted person's next message -- the
 * moderator's action visibly succeeded and then undid itself, with no record
 * that it had.
 *
 * `muted_by IS NULL` is the discriminator, mirroring `banned_by`. A human's
 * decision is undone by a human. The identical bug was found and fixed for bans
 * (see the auto-join comment in the event chat route), and the reasoning was
 * never carried across to mutes.
 *
 * Returns true if the user was auto-unmuted (caller should proceed normally),
 * false if they should remain muted.
 */
export async function checkAndAutoUnmute(
  userId: string,
  chatGroupId: string
): Promise<boolean> {
  try {
    const windowStart = new Date(Date.now() - AUTO_MUTE_WINDOW_MS)

    // Count recent violations in the mute window
    const recentHiddenCount = await abuseHiddenCount(userId, chatGroupId, windowStart)

    // If no recent violations, the mute window has passed — unmute
    if (recentHiddenCount < AUTO_MUTE_HIDDEN_COUNT) {
      const { count } = await db.chat_group_members.updateMany({
        where: {
          chat_group_id: chatGroupId,
          user_id: userId,
          status: "muted",
          // The whole fix: a mute somebody applied is not this timer's to lift.
          muted_by: null,
        },
        data: {
          status: "active",
          muted_at: null,
        },
      })

      // Nothing matched, so the mute was a human's. They stay muted, and the
      // caller must not be told they were released.
      if (count === 0) return false

      emitChatMemberMuted(chatGroupId, userId, false, "Auto-mute expired")

      logger.info("User auto-unmuted after mute window expired", {
        userId,
        chatGroupId,
      })

      return true
    }

    return false
  } catch (error) {
    logger.error("Failed to check auto-unmute", {
      userId,
      chatGroupId,
      error: String(error),
    })
    return false
  }
}

/** Map internal source names to Prisma enum values */
function mapSource(
  source: ModerationResult["source"]
): "auto_text" | "auto_image" | "auto_spam" | "auto_keyword" {
  switch (source) {
    case "keyword":
      return "auto_keyword"
    case "openai_text":
      return "auto_text"
    case "openai_image":
      return "auto_image"
    case "spam":
      return "auto_spam"
  }
}

/** A person's mute, by who applied it: a member of staff is Blend'n, anybody else running the night is the host. */
export function mutedByRole(muterRole: string): Exclude<MutedBy, "auto"> {
  return muterRole === "app_admin" ? "staff" : "host"
}

/**
 * Who muted somebody, from their row's `muted_by`, as the one word the muted
 * person is told (`MutedBy`): NULL is the room's filter, anybody else is a
 * person, told apart by their role. Undefined when the muter's account is
 * gone or cannot be read: muted, by nobody named, which is what a client does
 * with an absent value, so a failed lookup never fails the read or the refusal
 * it rides on. Never throws. Call it only for a member who is muted.
 */
export async function mutedByOf(mutedById: string | null): Promise<MutedBy | undefined> {
  if (mutedById === null) return "auto"
  try {
    const muter = await db.user.findUnique({ where: { id: mutedById }, select: { role: true } })
    if (!muter) logger.warn("Muter account not found; mute shown as by nobody named", { mutedById })
    return muter ? mutedByRole(muter.role) : undefined
  } catch (error) {
    logger.error("Muter lookup failed; mute shown as by nobody named", { mutedById, error: String(error) })
    return undefined
  }
}

/**
 * Why a muted person cannot post, in words that are true: the host's mute
 * names the host, the filter's says it was the filter, and a mute by staff or
 * by nobody known names nobody.
 */
export function mutedRefusal(mutedBy: MutedBy | undefined): string {
  if (mutedBy === "host") return "The host has muted you in this room."
  if (mutedBy === "auto") return "You are muted in this room. Your messages have been flagged for policy violations."
  return "You are muted in this room."
}

// Lives with the room's read rule, which a poll read needs without this
// module's socket imports (SCRUM-298); re-exported for its existing callers.
export { bannedRefusal } from "../chat-window"
