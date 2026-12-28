// Relative imports: scripts/under-18-accounts.ts runs this under tsx, and server.ts reaches it through the photo sweeper.
import { db } from "./db"
import { retainedProfilePhotoKeys } from "./retained-media"
import { movePhotoToPublic, objectPresence, ownedPhotoKey } from "./tigris"

/**
 * An account's photo files follow its age lock (`lib/under-18-lock.ts`).
 *
 * The rows are never changed: a photo comes back at the address it had, and
 * what moderation decided about it, kept by address, still stands.
 */

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Storage answers or gives up within 30 s, four times a move; the lock is held until it has. */
const MOVE = { maxWait: 10_000, timeout: 130_000 }

/**
 * Move one file while the account is locked, or while it is not; null when it
 * is the other way round, read once the file is ours to move.
 *
 * One move of a file at a time: two opposite ones side by side would each
 * delete the copy the other had just made.
 */
function moveWhile(locked: boolean, userId: string, key: string, move: (key: string) => Promise<boolean>): Promise<boolean | null> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`photo-move:${key}`}, 0))`
    const stamped = await tx.profiles.count({ where: { id: userId, under_18_since: { not: null } } })
    return (stamped > 0) === locked ? move(key) : null
  }, MOVE)
}

/** The account's own files that its row names (photos, blurred copy, avatar), each with the address it names. */
async function namedPhotos(userId: string): Promise<Map<string, string>> {
  const row = await db.profiles.findUnique({
    where: { id: userId },
    select: { photos: true, blur_photo: true, user: { select: { image: true } } },
  })
  const named = new Map<string, string>()
  for (const url of [...(row?.photos ?? []), row?.blur_photo, row?.user.image]) {
    if (!url) continue
    const key = ownedPhotoKey(url, userId)
    if (key && !named.has(key)) named.set(key, url)
  }
  return named
}

/**
 * The way back, once a lock has been lifted: every photo the row names is moved
 * to its public address, except one moderation pulled. `failed` names each file
 * that is not back, with why; it is still in the private bucket, and calling
 * this again tries it again. Never throws.
 */
export async function returnPhotos(userId: string): Promise<{ returned: string[]; failed: string[] }> {
  const returned: string[] = []
  const failed: string[] = []
  try {
    const pulled = await retainedProfilePhotoKeys(userId)
    for (const key of (await namedPhotos(userId)).keys()) {
      if (pulled.has(key)) continue
      try {
        const moved = await moveWhile(false, userId, key, movePhotoToPublic)
        if (moved) returned.push(key)
        else if (moved === null) failed.push(`${key}: the account is locked again`)
        else {
          // Nothing private to bring back: it never left, or this says what the public address answers.
          const presence = await objectPresence(key)
          if (presence !== "present") failed.push(`${key}: no private copy, and the public one is ${presence}`)
        }
      } catch (error) {
        failed.push(`${key}: ${reason(error)}`)
      }
    }
  } catch (error) {
    failed.push(`${userId}: its photos could not be read: ${reason(error)}`)
  }
  return { returned, failed }
}
