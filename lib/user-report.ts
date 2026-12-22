import type { Prisma } from "@prisma/client"

import { db } from "./db"
import { lockPair } from "./friends"
import { logger } from "./logger"

/**
 * File a report about a person, under the pair's lock (SCRUM-1636). The doors that ask `pairIsLinked` (a match, a
 * Lobby ask and its accept) read the pair's reports under that lock, so a report comes before one or after it, never
 * inside.
 *
 * The lock never costs a report: not had within 2 s, the report is written without it.
 *
 * Every report about a person goes through here, except one filed on leaving a conversation, whose transaction holds
 * the lock already (`leaveConversationIn`).
 */
export async function fileUserReport(report: Prisma.user_reportsUncheckedCreateInput): Promise<void> {
  try {
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`
      await lockPair(tx, report.reporter_id, report.reported_id)
      await tx.user_reports.create({ data: report })
    })
  } catch (error) {
    logger.warn("Filing a report without the pair's lock", { error: error instanceof Error ? error.message : String(error) })
    await db.user_reports.create({ data: report })
  }
}
