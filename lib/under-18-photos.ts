// Relative imports: scripts/under-18-accounts.ts runs this under tsx, and server.ts reaches it through the photo sweeper.
import { db } from "./db"
import { retainedProfilePhotoKeys } from "./retained-media"
import { movePhotoToPublic, objectPresence, ownedPhotoKey, withdrawFromPublic } from "./tigris"

/**
 * An account's photo files follow its age lock (`lib/under-18-lock.ts`).
 *
 * The rows are never changed: a photo comes back at the address it had, and
 * what moderation decided about it, kept by address, still stands.
 */

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The client, or the transaction that holds a file's lock. */
type Reader = Pick<typeof db, "profiles" | "photo_checks">

/** Storage answers or gives up within 30 s, four times a move; the lock is held until it has. */
const MOVE = { maxWait: 10_000, timeout: 130_000 }

/**
 * Runs `move` with no other move of the same file beside it: two opposite ones
 * would each delete the copy the other had just made. What the move depends on
 * is read inside, through the transaction it is given.
 */
function alone<T>(key: string, move: (tx: Reader) => Promise<T>): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`photo-move:${key}`}, 0))`
    return move(tx)
  }, MOVE)
}

/** An account as its photo files see it; `named`: its own files that its row names (photos, blurred copy, avatar), each with the address. */
async function photosOf(client: Reader, userId: string): Promise<{ live: boolean; locked: boolean; named: Map<string, string> }> {
  const row = await client.profiles.findUnique({
    where: { id: userId },
    select: { under_18_since: true, photos: true, blur_photo: true, user: { select: { image: true, deletedAt: true } } },
  })
  const named = new Map<string, string>()
  for (const url of [...(row?.photos ?? []), row?.blur_photo, row?.user.image]) {
    if (!url) continue
    const key = ownedPhotoKey(url, userId)
    if (key && !named.has(key)) named.set(key, url)
  }
  return { live: !!row && !row.user.deletedAt, locked: !!row?.under_18_since, named }
}

/** Why a photo may not be at its public address, or null when it may. */
async function keptPrivate(client: Reader, userId: string, key: string): Promise<string | null> {
  const { live, locked, named } = await photosOf(client, userId)
  if (!live) return "the account is deleted"
  if (locked) return "the account is locked again"
  if (!named.has(key)) return "the profile does not name it any more"
  return (await retainedProfilePhotoKeys(userId, client)).has(key) ? "moderation pulled it" : null
}

/**
 * Move one photo to its public address: true when it is there, false when there
 * is no private copy, or why it stays private.
 *
 * Asked again once it is public: a pull, a new lock or a deletion that came
 * while it was on its way found nothing public to take out, so it is taken out
 * here.
 */
function publish(userId: string, key: string): Promise<boolean | string> {
  return alone(key, async (tx) => {
    const before = await keptPrivate(tx, userId, key)
    if (before) return before
    if (!(await movePhotoToPublic(key))) return false
    const after = await keptPrivate(tx, userId, key)
    if (after) await withdrawFromPublic(key)
    return after ?? true
  })
}

/**
 * The way back, once a lock has been lifted: every photo the row names is moved
 * to its public address, except one moderation pulled. `failed` names each file
 * that is not back, with why; its private copy is kept, and calling this again
 * tries it again. Never throws.
 */
export async function returnPhotos(userId: string): Promise<{ returned: string[]; failed: string[] }> {
  const returned: string[] = []
  const failed: string[] = []
  try {
    const pulled = await retainedProfilePhotoKeys(userId)
    for (const key of (await photosOf(db, userId)).named.keys()) {
      if (pulled.has(key)) continue
      try {
        const published = await publish(userId, key)
        if (published === true) returned.push(key)
        else if (published) failed.push(`${key}: ${published}`)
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
