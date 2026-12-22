import { logger } from "@/lib/logger"
import { NextRequest } from "next/server"
import { z } from "zod"
import { db } from "@/lib/db"
import { getAuthenticatedUser } from "@/lib/mobile-auth"
import { userTargetFromRef } from "@/lib/user-ref"
import { userIdFromDmRef } from "@/lib/conversation-ref"
import { placeOfRef, recentLines } from "@/lib/report-evidence"
import { fileUserReport } from "@/lib/user-report"
import { rateLimit, userLimit } from "@/lib/rate-limit"
import {
  successResponse,
  errorResponse,
  validationErrorResponse,
  unauthorizedResponse,
  notFoundResponse,
  serverErrorResponse,
} from "@/lib/api-response"
import { readJson, REPORT_REASON_MAX, REPORT_DESCRIPTION_MAX } from "@/lib/api-input"

interface RouteParams {
  params: Promise<{ userId: string }>
}

const reportUserSchema = z.object({
  reason: z.string().min(1, "Reason is required").max(REPORT_REASON_MAX),
  description: z.string().max(REPORT_DESCRIPTION_MAX).optional(),
})

// POST /api/mobile/users/[userId]/report — Report a user
export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const authUser = await getAuthenticatedUser(request)
    if (!authUser) {
      return unauthorizedResponse("Authentication required")
    }

    const limited =
      (await rateLimit(request, userLimit("safety", "report-user", authUser.userId))) ??
      (await rateLimit(request, userLimit("reportDay", "report-day", authUser.userId)))
    if (limited) return limited

    // A room handle or a raw id (SCRUM-371); a forged handle reads as unknown. The same reading as block
    // (SCRUM-623): a Blend's or a crew's handle names somebody only to the people that room admits.
    const ref = (await params).userId
    const reportedId = (await userIdFromDmRef(authUser.userId, ref)) ?? (await userTargetFromRef(authUser.userId, ref))

    if (reportedId === authUser.userId) {
      return errorResponse("Cannot report yourself", 400)
    }

    const body = await readJson(request)
    const validation = reportUserSchema.safeParse(body)
    if (!validation.success) {
      return validationErrorResponse(validation.error)
    }

    const target = await db.user.findUnique({
      where: { id: reportedId },
      select: { id: true },
    })
    if (!target) {
      return notFoundResponse("User not found")
    }

    // Named by a room's or a DM's handle: their last lines there, for the review.
    const place = placeOfRef(ref)
    await fileUserReport({
      reporter_id: authUser.userId,
      reported_id: reportedId,
      reason: validation.data.reason,
      excerpt: place && (await recentLines(authUser.userId, reportedId, place)),
      // Same shape and same outage as the event report — see there.
      ...(validation.data.description !== undefined && { description: validation.data.description }),
    })

    return successResponse({ reported: true }, 201)
  } catch (error) {
    logger.error("Report user error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to submit report")
  }
}
