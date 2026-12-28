import type { PrismaClient } from "@prisma/client"
import { qaAccountWhere, realPersonWhere, staffAccounts } from "./test-accounts"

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

/** What a reset left of people outside the QA set (`realPersonWhere`): counts only, never who. */
export type SeedReset = {
  /** The night's room when a real person is a member of it or wrote in it: kept, and the seed fills it again. */
  roomId: string | null
  left: { rsvps: number; going: number; checkIns: number; members: number; messages: number }
}

/**
 * `seed-blr-scenarios --apply`: clear one scenario event's social rows before it is seeded again, the seed's own
 * accounts' (`seedUserIds`), what older seeds wrote as `staffAccounts()` (SCRUM-1650), and in the room the QA set's;
 * nobody else's (SCRUM-1599). A room with only the QA set in it is deleted whole, as before; one a real person is in
 * is kept, without the QA set's members and messages.
 * What hangs on a QA message goes with it, a real person's reaction, poll vote or flag included; a reply to one stays.
 */
export async function resetSeededSocial(db: ResetDb, eventId: string, seedUserIds: string[], organiserId: string): Promise<SeedReset> {
  const staff = staffAccounts()
  const seed = { event_id: eventId, OR: [{ user_id: { in: seedUserIds } }, ...(staff ? [{ user: { email: { in: staff } } }] : [])] }
  await db.event_rsvps.deleteMany({ where: seed })
  await db.event_favorites.deleteMany({ where: seed })
  await db.event_ratings.deleteMany({ where: seed })
  await db.event_match_preferences.deleteMany({ where: seed })
  await db.presence_sessions.deleteMany({ where: seed })
  await db.event_check_ins.deleteMany({ where: seed })
  await db.event_announcements.deleteMany({ where: { event_id: eventId, sent_by: organiserId } })

  // The real-person test is in the delete's own filter, so the script holds no gap of its own between asking and deleting.
  // shortcut: not a lock (Prisma may select the ids, then delete), so a real join in that instant can still go with the room; lock it if this ever runs where people are.
  const user = realPersonWhere()
  await db.chat_groups.deleteMany({ where: { event_id: eventId, members: { none: { user } }, messages: { none: { user } } } })
  const kept = await db.chat_groups.findFirst({ where: { event_id: eventId }, select: { id: true } })
  if (kept) {
    await db.chat_messages.deleteMany({ where: { chat_group_id: kept.id, user: qaAccountWhere() } })
    await db.chat_group_members.deleteMany({ where: { chat_group_id: kept.id, user: qaAccountWhere() } })
  }

  const [rsvps, going, checkIns, members, messages] = await Promise.all([
    db.event_rsvps.count({ where: { event_id: eventId, user } }),
    db.event_rsvps.count({ where: { event_id: eventId, user, status: "going" } }),
    db.event_check_ins.count({ where: { event_id: eventId, user } }),
    kept ? db.chat_group_members.count({ where: { chat_group_id: kept.id, user } }) : 0,
    kept ? db.chat_messages.count({ where: { chat_group_id: kept.id, user } }) : 0,
  ])
  return { roomId: kept?.id ?? null, left: { rsvps, going, checkIns, members, messages } }
}
