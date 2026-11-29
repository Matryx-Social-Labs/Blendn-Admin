import { db } from "@/lib/db"
import { logger } from "@/lib/logger"
import { sendPushNotification } from "@/lib/push-notifications"
import { clip } from "@/lib/utils"

/** At most this many wave pushes reach one person in a rolling hour (register D-060). */
export const WAVE_PUSHES_PER_HOUR = 3
const HOUR_MS = 60 * 60 * 1000
/** As the Lobby's pushes clip the event's name. */
const EVENT_TITLE_MAX = 60

/**
 * Somebody in the room waved at you (SCRUM-1527): "Someone at {event} waved at you". Nothing of the sender, not a name,
 * a pseudonym or an id: a lock screen is read by other people, and the room says who. The route decides who is pushed
 * (both inside now, the ping not held, not a wave back); this says what and how often.
 *
 * Nothing at all (no push, no bell row) for somebody who switched waves off (`profiles.push_waves`), nor past
 * `WAVE_PUSHES_PER_HOUR` in an hour: that wave is still stored and listed, and one log line says so. Quiet hours need
 * nothing here: an open check-in rings at any hour (`lib/quiet-hours.ts`). Never throws.
 *
 * ponytail: the hour is counted from the bell rows, so two waves in the same instant may both pass the third slot; a
 * fourth push in an hour at worst. A lock under the recipient if that ever matters.
 */
export async function notifyWave(eventId: string, recipientId: string): Promise<boolean> {
  try {
    const [event, room, profile, lastHour] = await Promise.all([
      db.events.findUnique({ where: { id: eventId }, select: { title: true } }),
      db.chat_groups.findUnique({ where: { event_id: eventId }, select: { id: true } }),
      db.profiles.findUnique({ where: { id: recipientId }, select: { push_waves: true } }),
      db.notifications.count({ where: { user_id: recipientId, kind: "wave", created_at: { gt: new Date(Date.now() - HOUR_MS) } } }),
    ])
    if (!event || profile?.push_waves === false) return false
    if (lastHour >= WAVE_PUSHES_PER_HOUR) {
      logger.info("Wave push capped", { eventId })
      return false
    }
    const title = clip(event.title, EVENT_TITLE_MAX)
    return await sendPushNotification({
      userId: recipientId,
      title,
      body: `Someone at ${title} waved at you`,
      data: { type: "wave", eventId, ...(room && { chatGroupId: room.id }) },
    })
  } catch (error) {
    // `error`, which reaches Sentry: a failure here stops every wave push, and a warn is seen by nobody.
    logger.error("Wave push failed", { eventId, error: error instanceof Error ? error.message : String(error) })
    return false
  }
}
