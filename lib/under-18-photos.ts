// Relative imports: scripts/under-18-accounts.ts runs this under tsx, and server.ts reaches it through the photo sweeper.
import type { Prisma } from "@prisma/client"

import { db } from "./db"
import { logger } from "./logger"
import { retainedProfilePhotoKeys } from "./retained-media"
import { isConfigured, listPublicObjects, movePhotoToPrivate, movePhotoToPublic, objectPresence, ownedPhotoKey } from "./tigris"

/**
 * An account's photo files follow its age lock (`lib/under-18-lock.ts`): none
 * is at a public address while the account is locked, and they are back at the
 * same addresses once the lock is lifted.
 *
 * The rows are never changed: a photo comes back at the address it had, and
 * what moderation decided about it, kept by address, still stands.
 */

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The client, or the transaction that holds a file's lock. */
type Reader = Pick<typeof db, "profiles" | "photo_checks">

/**
 * Storage answers or gives up within 30 s, four times a move; a way back may
 * undo its move, four more; and each lock is waited for 5 s. So no lock is let
 * go while a file is on its way.
 */
const MOVE = { maxWait: 10_000, timeout: 260_000 }

/**
 * Runs `move` with no other move of the same file beside it: two opposite ones
 * would each delete the copy the other had just made. What the move depends on
 * is read inside, through the transaction it is given.
 */
function alone<T>(key: string, move: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`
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
 * The account's checks are locked meanwhile. A pull writes its verdict there and
 * then takes the public copy out, by a copy to the private bucket: between the
 * two last steps of the move, both would be lost. So it waits, and finds the
 * photo public. The erasure waits there too, and then sweeps.
 *
 * Asked again after the move, finished or failed: an account locked meanwhile,
 * or a photo taken off the profile, found nothing public to take out, so it is
 * taken out here. So is one that cannot be asked about.
 */
function publish(userId: string, key: string): Promise<boolean | string> {
  return alone(key, async (tx) => {
    await tx.$queryRaw`SELECT url FROM photo_checks WHERE user_id = ${userId} FOR UPDATE`
    const before = await keptPrivate(tx, userId, key)
    if (before) return before
    let moved: boolean | undefined
    let after: string | null = null
    try {
      moved = await movePhotoToPublic(key)
    } finally {
      // False: nothing was moved, so a doubt takes nothing back.
      after = await keptPrivate(tx, userId, key).catch((error: unknown) => (moved === false ? null : `it could not be asked about again: ${reason(error)}`))
      if (after) await movePhotoToPrivate(key)
    }
    return after ?? moved === true
  })
}

/**
 * The way back, once a lock has been lifted: every photo the row names is moved
 * to its public address, except one moderation pulled, which is taken out if it
 * is there. `failed` names each file that is not back, with why; its private
 * copy is kept, and calling this again tries it again. Never throws.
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
    // A pull beside this waited for it, and may have given up once its verdict was recorded.
    for (const key of await retainedProfilePhotoKeys(userId)) await movePhotoToPrivate(key)
  } catch (error) {
    failed.push(`${userId}: its photos could not be read, or a pulled one not taken out: ${reason(error)}`)
  }
  return { returned, failed }
}

/** Every key under the account's own prefix in the public bucket. */
async function publicKeys(userId: string): Promise<string[]> {
  const keys: string[] = []
  let next: string | undefined
  do {
    const page = await listPublicObjects(`profile/${userId}/`, next)
    keys.push(...page.objects.map((o) => o.key))
    next = page.next
  } while (next)
  return keys
}

/**
 * Take a locked account's photo files out of the public bucket: its whole
 * prefix, named by the row or not, judged or not. Waiting for a verdict would
 * leave the photo public for as long as the vendor is down, and erasing it
 * unseen would lose one we may have to report, so an unjudged one moves too and
 * is judged from the private copy (`lib/photo-sweeper.ts`).
 *
 * A file that did not move is logged and counted, and the next pass tries it
 * again. A lock lifted before or during this ends with the photos back. Never
 * throws.
 */
export async function withdrawPhotos(userId: string): Promise<{ moved: number; failed: number }> {
  let moved = 0
  let failed = 0
  const notMoved = (error: unknown, key?: string) => {
    failed++
    logger.error("A locked account's photo may still be in the public bucket; the next pass tries again", { userId, key, error: reason(error) })
  }
  try {
    const { live, locked, named } = await photosOf(db, userId)
    if (live && locked) {
      // Before any file moves: one with no check on record is on no list to be judged from.
      await db.photo_checks.createMany({
        data: [...named.values()].map((url) => ({ url, user_id: userId, checked: false })),
        skipDuplicates: true,
      })
      for (const key of await publicKeys(userId)) {
        try {
          const gone = await alone(key, async (tx) => {
            const now = await photosOf(tx, userId)
            return now.live && now.locked && (await movePhotoToPrivate(key))
          })
          if (gone) moved++
        } catch (error) {
          notMoved(error, key)
        }
      }
    }
    if (!(await photosOf(db, userId)).locked) {
      const { failed: notBack } = await returnPhotos(userId)
      if (notBack.length > 0) logger.error("Photos are not back after an age lock was lifted", { userId, notBack })
    }
  } catch (error) {
    notMoved(error)
  }
  return { moved, failed }
}

/** The lock withdraws its own account's files; a run only finishes what that left, so few accounts have anything to move. */
const ACCOUNTS_PER_PASS = 25
/** The judging of everybody's photos waits for this pass, so with storage hanging it stops after the account in hand. */
const PASS_MS = 5 * 60_000
/**
 * Where the next pass starts, so a locked account past the limit is reached.
 * shortcut: in this process's memory, so a restart starts from the oldest
 * again; keep it in a column once more accounts are locked than one day's
 * passes reach.
 */
let offset = 0

/**
 * One pass over the locked accounts, longest locked first, at most `limit`, and
 * no new one once `ms` have passed: what `withdrawPhotos` could not finish, what
 * arrived on an upload link given out before the lock, and the accounts
 * `scripts/under-18-accounts.ts` locked. An account with nothing public costs
 * one listing.
 */
export async function withdrawLockedPhotos(limit = ACCOUNTS_PER_PASS, ms = PASS_MS): Promise<void> {
  if (!isConfigured()) return
  const until = Date.now() + ms
  const accounts = await db.profiles.findMany({
    where: { under_18_since: { not: null }, user: { deletedAt: null } },
    select: { id: true },
    orderBy: [{ under_18_since: "asc" }, { id: "asc" }],
    skip: offset,
    take: limit,
  })
  let done = 0
  let moved = 0
  let failed = 0
  for (const { id } of accounts) {
    const result = await withdrawPhotos(id)
    moved += result.moved
    failed += result.failed
    done++
    if (Date.now() >= until) break
  }
  const reachedTheLast = done === accounts.length && done < limit
  offset = reachedTheLast ? 0 : offset + done
  logger.info("Locked accounts' photo files checked", { accounts: done, moved, failed })
}
