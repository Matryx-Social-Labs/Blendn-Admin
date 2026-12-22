import type { Prisma } from "@prisma/client"

import { db } from "./db"
import { holdRequestsBetween, lockPair } from "./friends"
import { logger } from "./logger"

/**
 * File a report about a person, under the pair's lock (SCRUM-1636). The doors that ask `pairIsLinked` (a match, a
 * Lobby ask and its accept) read the pair's reports under that lock, so a report comes before one or after it, never
 * inside.
 *
 * A friend request waiting between the two is held with it, and reads from then on as one taken back (SCRUM-1635).
 * That too is under the lock: an ask already on its way would otherwise be written after it.
 *
 * Neither ever costs a report: not done within 2 s, the report is written alone (an accept reads it and refuses).
 *
 * Every report about a person goes through here, except one filed on leaving a conversation, whose transaction holds
 * the lock already (`leaveConversationIn`); a waiting request it leaves alone, as leaving without a report does.
 */
export async function fileUserReport(report: Prisma.user_reportsUncheckedCreateInput): Promise<void> {
  try {
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`
      await lockPair(tx, report.reporter_id, report.reported_id)
      await tx.user_reports.create({ data: report })
      await holdRequestsBetween(tx, report.reporter_id, report.reported_id)
    })
  } catch (error) {
    logger.warn("Filing a report without the pair's lock", { error: error instanceof Error ? error.message : String(error) })
    await db.user_reports.create({ data: report })
  }
}
