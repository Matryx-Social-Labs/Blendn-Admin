import { checkImageContent } from "./moderation/openai-moderation"
import { forcedHide } from "./moderation/staging-override"
import { holdSexualImage } from "./moderation/sexual-image-hold"
import { deleteFile, ownedPhotoKey, sealUpload, withdrawFromPublic, type SealRefusal } from "./tigris"
import { db } from "./db"
import { logger } from "./logger"
import { notePulledProfilePhoto, recordPhotoCheck, recordPhotoPulled } from "./photo-checks"

/**
 * Whether a photo may go on a profile.
 *
 * Until now, **nothing checked profile photos at all.** `checkImageContent` has
 * existed and been wired to chat media since the moderation pipeline shipped;
 * no profile photo had ever been through it. Photos are about to be the price
 * of being visible in a room, so "unchecked" stops being acceptable.
 *
 * Three gates, in a deliberate order — cheapest and most certain first:
 *
 *   1. **Ours, and theirs.** `ownedPhotoKey` proves the URL points at an object
 *      in our bucket under `profile/<userId>/`. Nothing below runs otherwise,
 *      because everything below either fetches the URL or hands it to a vendor
 *      that will. This is the SSRF gate, and it is first for that reason.
 *   2. **Not blank.** One `HeadObject`; no download, no decode. A solid colour,
 *      a lens cap or a wall compresses to a few KB where a photograph is
 *      hundreds.
 *   3. **Not harmful.** OpenAI's omni-moderation endpoint, which is free for
 *      both text and images.
 */

export type PhotoRejection =
  | { ok: false; code: "not_ours"; message: string }
  | { ok: false; code: "too_small"; message: string }
  | { ok: false; code: "unsafe"; message: string }
  | { ok: false; code: "too_large"; message: string }
  | { ok: false; code: "wrong_type"; message: string }

/** `url` is the sealed copy: the one the profile stores (SCRUM-425). */
export type PhotoVerdict = { ok: true; checked: boolean; url: string } | PhotoRejection

/**
 * 8 KB.
 *
 * A 1000×1000 solid-colour JPEG lands around 5–15 KB; a real photograph off any
 * phone camera is hundreds of KB even after the client's compression pass. The
 * floor sits below anything real and above anything empty, and it is a floor
 * rather than a range because "suspiciously large" is not a thing we care about
 * — the folder's ceiling is applied to the sealed copy.
 */
export const MIN_PHOTO_BYTES = 8_000

/**
 * The cheap gates, on the request path: ours, uploaded, not blank, not huge.
 *
 * The vendor check runs in `moderateProfilePhoto` after the response, so the
 * profile PUT — the write the person is watching a spinner for — does not wait
 * on OpenAI fetching and scoring the image. A photo the vendor could not check
 * is recorded `checked: false`, and `lib/photo-sweeper.ts` checks it again.
 */
export async function checkProfilePhoto(url: string, userId: string): Promise<PhotoVerdict> {
  return sealOwn(url, userId, MIN_PHOTO_BYTES, undefined, PHOTO_REFUSAL)
}

/**
 * The largest file that is still a blur (SCRUM-476).
 *
 * The app's derivative is a 40-pixel-wide JPEG at quality 0.4: 1–2 KB for any
 * portrait shape. The blurred copy is exactly what a viewer who has not
 * identified someone is allowed to see, so the ceiling sits just above what the
 * app makes rather than at a photo's floor (8 KB is a recognisable ~150 px).
 */
export const MAX_BLUR_BYTES = 4_000

/** The blurred copy of the primary photo: the caller's own upload, sealed, and small. */
export async function checkBlurPhoto(url: string, userId: string): Promise<PhotoVerdict> {
  return sealOwn(url, userId, 1, MAX_BLUR_BYTES, BLUR_REFUSAL)
}

async function sealOwn(
  url: string,
  userId: string,
  minBytes: number,
  maxBytes: number | undefined,
  refusals: Record<SealRefusal, PhotoRejection>
): Promise<PhotoVerdict> {
  const key = ownedPhotoKey(url, userId)
  if (!key) {
    return {
      ok: false,
      code: "not_ours",
      message: "Upload photos through the app rather than linking to them",
    }
  }
  /*
   * The copy is what is measured and stored (SCRUM-425). The URL the client
   * uploaded to can write for 15 minutes, which is how a photo was swapped
   * for another after it was attached and moderated; nobody holds one for the
   * copy.
   */
  const sealed = await sealUpload(key, "profile", userId, minBytes, maxBytes)
  if ("refused" in sealed) return refusals[sealed.refused]
  return { ok: true, checked: false, url: sealed.url }
}

const PHOTO_REFUSAL: Record<SealRefusal, PhotoRejection> = {
  // Almost always a client posting the URL before the upload finished, which
  // is worth saying plainly rather than calling it a rejection.
  missing: { ok: false, code: "too_small", message: "That photo did not finish uploading. Try again." },
  too_small: { ok: false, code: "too_small", message: "That looks like a blank image. Pick a photo of yourself." },
  too_large: { ok: false, code: "too_large", message: "That photo is too large. Pick one under 10 MB." },
  wrong_type: { ok: false, code: "wrong_type", message: "That file isn’t a photo. Pick a JPEG, PNG or WebP." },
}

const BLUR_REFUSAL: Record<SealRefusal, PhotoRejection> = {
  ...PHOTO_REFUSAL,
  too_large: { ok: false, code: "too_large", message: "The blurred copy of your photo is too sharp to send. Update the app and try again." },
}

/**
 * Pull a photo off the profile and out of the public bucket (SCRUM-479): the
 * verdict, then the two profile writes, then the withdrawal. Shared by the
 * vendor's "hide" and by the sweep's fail-closed rule for a URL that is not
 * the person's own object (SCRUM-732).
 */
export async function pullPhoto(url: string, userId: string): Promise<void> {
  await recordPhotoPulled(url, userId)
  /*
   * Against the row as it is now, locked. The read-then-write this
   * replaces wrote back a list read before the write, so a photo the
   * person added in between went with the pulled one. The blur is of the
   * primary (SCRUM-476): a pulled primary takes its blur with it. `prior`
   * is the locked row before the update, which is how the cleared blur
   * comes back; an unlocked self-join reads the statement's snapshot and
   * names the wrong blur when a save commits first (reproduced on PG 17).
   * Not `old`, which PG 18 reserves in RETURNING.
   * `User.image` in the same transaction, as the PUT writes both.
   */
  const row = await db.$transaction(async (tx) => {
    const [pulledRow] = await tx.$queryRaw<{ photos: string[]; cleared_blur: string | null; was_main: boolean | null }[]>`
      UPDATE profiles p
         SET photos = array_remove(p.photos, ${url}),
             blur_photo = CASE WHEN p.photos[1] = ${url} THEN NULL ELSE p.blur_photo END
        FROM (SELECT id, photos, blur_photo FROM profiles WHERE id = ${userId} FOR UPDATE) prior
       WHERE prior.id = p.id
   RETURNING p.photos,
             CASE WHEN prior.photos[1] = ${url} THEN prior.blur_photo END AS cleared_blur,
             (prior.photos[1] = ${url}) AS was_main
    `
    if (pulledRow) {
      await tx.user.update({ where: { id: userId }, data: { image: pulledRow.photos[0] ?? null } })
    }
    return pulledRow
  })
  // The blur of a pulled photo is that photo, smaller: pulled with it.
  if (row?.cleared_blur) await recordPhotoPulled(row.cleared_blur, userId)
  await withdraw(url, userId)
  if (row?.cleared_blur) await withdraw(row.cleared_blur, userId)
  /*
   * Last, and on its own: telling the owner (`photo_states`, lib/photo-checks.ts)
   * is a courtesy, and it ran BEFORE the withdrawals once, so a failed write
   * left the photo off the profile and still in the public bucket. A failure
   * here costs the owner the notice, and nothing else.
   */
  if (row) {
    await notePulledProfilePhoto(url, userId, row.was_main === true).catch((error: unknown) => {
      logger.warn("Could not record that a photo was pulled for its owner's notice", {
        userId,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }
  logger.warn("Profile photo removed after moderation", { userId })
}

/** These run in `after()` or the sweep, never under a person's request, so a vendor hiccup is retried before it counts (SCRUM-732). */
const PHOTO_CHECK = { retries: 2 } as const

/**
 * The vendor check, after the response. Pulls the photo if it fails.
 *
 * Runs inside `after()` from the profile PUT, so nobody is waiting on it.
 * A `hide` verdict removes the URL from the profile and, if it was the
 * primary, from `User.image` too — the same two writes the PUT made, undone.
 *
 * Pulled means pulled (SCRUM-479): the verdict is recorded first, so a save
 * that re-sends the URL drops it (the profile PUT reads `pulledPhotos`), and
 * the object leaves the public bucket, kept privately for its 180 days
 * (docs/RETENTION.md). A viewer who was already served the URL gets a 404.
 *
 * `readAt` is where the vendor reads the picture when that is not its public
 * address (a locked account's, `lib/photo-sweeper.ts`). The verdict is still
 * recorded and acted on under `url`; one pulled there is private already.
 */
export async function moderateProfilePhoto(url: string, userId: string, readAt = url): Promise<void> {
  try {
    const check = forcedHide(userId) ?? (await checkImageContent(readAt, PHOTO_CHECK))
    if (check.checked && check.result?.action === "hide") {
      // The page goes whether or not the pull went through: a failed pull is logged below, and needs a person more.
      try {
        await pullPhoto(url, userId)
      } finally {
        await holdSexualImage(check, "profile", ownedPhotoKey(url, userId), userId)
      }
      return
    }
    // Before the verdict is recorded: a delete that fails leaves the row unchecked, so the sweeper comes back.
    if (check.checked) await deleteIfRemoved(url, userId)
    await recordPhotoCheck(url, userId, check.checked)
  } catch (error) {
    // Nothing above us: `after()` reports a rejection with a bare
    // console.error, which is not where this app's errors go. A photo that
    // should have come down and did not is worth a real log line.
    logger.error("Profile photo moderation failed; photo left in place", {
      userId,
      // Which photo, not a link to the person's face in a 180-day log (SCRUM-1512).
      key: ownedPhotoKey(url, userId),
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * The vendor check for a blurred photo, after the response (SCRUM-476).
 *
 * Only clears the column if it still holds this URL: a newer blur saved in the
 * meantime is not this verdict's to remove.
 */
export async function moderateBlurPhoto(url: string, userId: string, readAt = url): Promise<void> {
  try {
    const check = forcedHide(userId) ?? (await checkImageContent(readAt, PHOTO_CHECK))
    if (check.checked && check.result?.action === "hide") {
      try {
        await recordPhotoPulled(url, userId)
        await db.profiles.updateMany({ where: { id: userId, blur_photo: url }, data: { blur_photo: null } })
        await withdraw(url, userId)
        logger.warn("Blurred profile photo removed after moderation", { userId })
      } finally {
        await holdSexualImage(check, "blur", ownedPhotoKey(url, userId), userId)
      }
      return
    }
    // Recorded like a photo, so one that could not be checked is on the same list.
    await recordPhotoCheck(url, userId, check.checked)
    // Replaced while it waited for this verdict: the write that replaced it left it
    // for us to judge, and it is clean, so it goes now (SCRUM-520). Clean is no
    // result (the image check) or an "allow".
    if (check.checked && (!check.result || check.result.action === "allow")) {
      const current = await db.profiles.findUnique({ where: { id: userId }, select: { blur_photo: true } })
      if (current?.blur_photo !== url) await deleteReplacedBlur(url, userId)
    }
  } catch (error) {
    logger.error("Blurred photo moderation failed; left in place", {
      userId,
      key: ownedPhotoKey(url, userId),
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Off the public bucket, if it is the person's own photo; anything else was
 * never stored. A failure is logged here rather than thrown, so one object that
 * would not move does not leave the other where it was, and the line says what
 * is true: the row is already changed, the public copy is not. Account
 * deletion withdraws every pulled key again before it sweeps.
 */
async function withdraw(url: string, userId: string): Promise<void> {
  const key = ownedPhotoKey(url, userId)
  if (!key) return
  try {
    await withdrawFromPublic(key)
  } catch (error) {
    logger.error("Pulled photo is still in the public bucket; withdrawal failed", {
      userId,
      key,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * The owner's own delete of a profile photo (`DELETE /uploads/delete`), unless
 * moderation still holds it (SCRUM-1393).
 *
 * Pulled: withdrawn, not deleted -- the copy is what the 180-day hold keeps,
 * and this retries a withdrawal that failed at the pull. Not judged yet (an
 * outage, or the check still running after the save): left where moderation
 * reaches it, the public URL, and recorded unchecked so the sweeper judges it;
 * the clean verdict deletes it (`deleteIfRemoved`). Withdrawing it instead
 * would keep a clean one: that delete reaches the public bucket only.
 */
export async function deleteOwnPhoto(url: string, key: string, userId: string): Promise<void> {
  if (await isPulled(key, userId)) return withdrawFromPublic(key)
  const check = await db.photo_checks.findUnique({ where: { url }, select: { checked: true } })
  if (check?.checked) return deleteFile(key)
  // Not `recordPhotoCheck`, which swallows a failure: without this row nothing judges the photo, so the app retries.
  await db.photo_checks.upsert({ where: { url }, update: {}, create: { url, user_id: userId, checked: false } })
}

/** Moderation pulled this object under any spelling of its URL: `photo_checks` rows are per spelling, the object is one. */
async function isPulled(key: string, userId: string): Promise<boolean> {
  const rows = await db.photo_checks.findMany({ where: { user_id: userId, hidden: true }, select: { url: true } })
  return rows.some((r) => ownedPhotoKey(r.url, userId) === key)
}

/** A photo its owner deleted while it waited for this clean verdict goes now, like a replaced blur (SCRUM-520). */
async function deleteIfRemoved(url: string, userId: string): Promise<void> {
  const key = ownedPhotoKey(url, userId)
  if (!key) return
  const [profile, user, pulled] = await Promise.all([
    db.profiles.findUnique({ where: { id: userId }, select: { photos: true, blur_photo: true } }),
    db.user.findUnique({ where: { id: userId }, select: { image: true } }),
    // A concurrent check pulled it: the hold's private copy is made from this public object.
    isPulled(key, userId),
  ])
  // By object, not spelling: a `?query` variant of the URL names the same key.
  const names = (u: string | null | undefined) => !!u && ownedPhotoKey(u, userId) === key
  if (pulled || profile?.photos.some(names) || names(profile?.blur_photo) || names(user?.image)) return
  await deleteFile(key)
}

/**
 * A blur the profile no longer points at, out of storage (SCRUM-520).
 *
 * The column moved on and the object stayed: one test profile held seven stale
 * blurs, each still served to anyone holding its URL, and every viewer of the
 * card had been handed one. Called after the response of the write that
 * replaced or cleared it.
 *
 * Only once moderation has judged it and let it stand. One it pulled is already
 * withdrawn and held (SCRUM-479); one not yet judged -- moderation still running,
 * or an outage left it unchecked -- stays for the verdict, because deleting it
 * first would lose exactly what that hold keeps.
 *
 * One replaced while its verdict was pending is deleted by `moderateBlurPhoto`
 * when the verdict passes. One never judged stays until the account's prefix
 * sweep.
 */
export async function deleteReplacedBlur(url: string, userId: string): Promise<void> {
  const key = ownedPhotoKey(url, userId)
  if (!key) return
  try {
    const check = await db.photo_checks.findUnique({ where: { url }, select: { checked: true, hidden: true } })
    if (!check?.checked || check.hidden) return
    await deleteFile(key)
  } catch (error) {
    logger.warn("Replaced blur photo not deleted", {
      userId,
      key,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
