import { logger } from "@/lib/logger"
import { NextRequest } from "next/server"
import { z } from "zod"
import { getAuthenticatedUser } from "@/lib/mobile-auth"
import { rateLimit, userLimit } from "@/lib/rate-limit"
import { deleteOwnPhoto } from "@/lib/photos"
import { ownedPhotoKey } from "@/lib/tigris"
import {
  successResponse,
  unauthorizedResponse,
  validationErrorResponse,
  errorResponse,
  serverErrorResponse,
} from "@/lib/api-response"
import { readJson } from "@/lib/api-input"

const deleteSchema = z.object({
  url: z.string().url(),
})

export async function DELETE(request: NextRequest) {
  try {
    const authUser = await getAuthenticatedUser(request)
    if (!authUser) {
      return unauthorizedResponse("Invalid or expired token")
    }

    const limited = await rateLimit(request, userLimit("upload", "upload-delete", authUser.userId))
    if (limited) return limited

    const body = await readJson(request)
    const parsed = deleteSchema.safeParse(body)
    if (!parsed.success) {
      return validationErrorResponse(parsed.error)
    }

    const { url } = parsed.data

    /*
     * Exact host, https, decoded, no traversal, and `profile/{userId}/` -- the
     * binding `checkProfilePhoto` already uses before it fetches anything. The
     * previous parser matched the bucket hostname anywhere in the string and
     * then trusted `split("/")[1]`. Only profile photos: the app deletes
     * nothing else here, a sent chat image is a sealed copy no author holds
     * (SCRUM-448), and event media is the dashboard's (SCRUM-1393).
     */
    const key = ownedPhotoKey(url, authUser.userId)
    if (!key) {
      return errorResponse("You do not have permission to delete this file", 403)
    }

    // Kept, not deleted, while moderation holds it; the answer is the same either way.
    await deleteOwnPhoto(url, key, authUser.userId)

    return successResponse({ deleted: true })
  } catch (error) {
    logger.error("Delete file error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to delete file")
  }
}
