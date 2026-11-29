import { errorResponse, ErrorCode } from "@/lib/api-response"
import { mutedByOf, mutedRefusal } from "@/lib/moderation/actions"

/**
 * The 403 `USER_MUTED` every send or reaction by a muted member gets, with
 * `mutedBy` beside the sentence. Its own file, for the routes: `next/server`
 * must not be reachable from `server.ts` (`server-import-boundary.test.ts`),
 * and `lib/moderation/actions.ts` is.
 */
export async function mutedRefusalResponse(membership: { muted_by: string | null }, reasonCode?: string) {
  const mutedBy = await mutedByOf(membership.muted_by)
  return errorResponse(mutedRefusal(mutedBy), 403, ErrorCode.USER_MUTED, reasonCode, mutedBy && { mutedBy })
}
