import type { PrismaClient } from "@prisma/client"

type ResetDb = Pick<
  PrismaClient,
  | "event_rsvps"
  | "event_favorites"
  | "event_ratings"
  | "event_match_preferences"
  | "presence_sessions"
  | "event_check_ins"
  | "event_announcements"
  | "chat_groups"
  | "chat_group_members"
  | "chat_messages"
>

/** `seed-blr-scenarios --apply`: clear one scenario event's social rows before it is seeded again. */
export async function resetSeededSocial(db: ResetDb, eventId: string, seedUserIds: string[], organiserId: string) {
  await db.event_rsvps.deleteMany({ where: { event_id: eventId, user_id: { in: seedUserIds } } })
  await db.event_favorites.deleteMany({ where: { event_id: eventId, user_id: { in: seedUserIds } } })
  await db.event_ratings.deleteMany({ where: { event_id: eventId, user_id: { in: seedUserIds } } })
  await db.event_match_preferences.deleteMany({ where: { event_id: eventId, user_id: { in: seedUserIds } } })
  await db.presence_sessions.deleteMany({ where: { event_id: eventId, user_id: { in: seedUserIds } } })
  await db.event_check_ins.deleteMany({ where: { event_id: eventId, user_id: { in: seedUserIds } } })
  await db.event_announcements.deleteMany({ where: { event_id: eventId, sent_by: organiserId } })
  await db.chat_groups.deleteMany({ where: { event_id: eventId } })
}
