import { NextRequest } from "next/server"

/*
 * A person's own delete never destroys a photo moderation still holds (SCRUM-1393).
 *
 * `DELETE /api/mobile/uploads/delete` deleted any `profile/<me>/` object
 * outright. Moderation reaches a photo only at its public URL (the sweeper
 * HEADs the public bucket, the vendor fetches the URL), so one it had not
 * judged yet -- an outage, or the check still running after the save -- was
 * gone before a hide could hold it for its 180 days. Now an unjudged photo
 * stays where moderation reaches it, recorded unchecked so the sweeper judges
 * it; a pulled one is withdrawn, not deleted; and a clean verdict on a photo
 * the profile no longer names deletes it then, so the delete still happens.
 */
process.env.MOBILE_JWT_SECRET = process.env.MOBILE_JWT_SECRET ?? "itest-mobile-secret-0123456789abcdefghij"

jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
jest.mock("next/server", () => ({ ...jest.requireActual("next/server"), after: jest.fn() }))
jest.mock("@/lib/moderation/openai-moderation", () => ({ checkImageContent: jest.fn() }))
/** Raw uploads a seal has consumed: the real `sealUpload` deletes its source once the copy is written (upload-seal.test.ts). */
const mockSealedSources = new Set<string>()
jest.mock("@/lib/tigris", () => ({
  ...jest.requireActual("@/lib/tigris"),
  deleteFile: jest.fn().mockResolvedValue(undefined),
  withdrawFromPublic: jest.fn().mockResolvedValue(undefined),
  sealUpload: jest.fn(async (key: string, _folder: string, userId: string) => {
    if (mockSealedSources.has(key)) return { refused: "missing" }
    mockSealedSources.add(key)
    // A key of its own each time, as `generateKey(folder, "sealed", userId)` makes one.
    const sealedKey = `profile/${userId}/sealed-${mockSealedSources.size}-${key.split("/").pop()}`
    return {
      key: sealedKey,
      url: `https://${process.env.TIGRIS_BUCKET || "blendn-media"}.fly.storage.tigris.dev/${sealedKey}`,
      bytes: 120_000,
      contentType: "image/jpeg",
    }
  }),
}))

import { after } from "next/server"
import { checkImageContent } from "@/lib/moderation/openai-moderation"
import { signAccessToken } from "@/lib/mobile-auth"
import { moderateProfilePhoto } from "@/lib/photos"
import { deleteFile, withdrawFromPublic } from "@/lib/tigris"
import { db as appDb } from "@/lib/db"
import { db, closeDb, makeUser, onboard } from "./helpers"

// eslint-disable-next-line @typescript-eslint/no-require-imports
const deleteRoute = require("@/app/api/mobile/uploads/delete/route") as typeof import("@/app/api/mobile/uploads/delete/route")
// eslint-disable-next-line @typescript-eslint/no-require-imports
const profileRoute = require("@/app/api/mobile/profiles/[userId]/route") as
  typeof import("@/app/api/mobile/profiles/[userId]/route")

const users: string[] = []
afterAll(async () => {
  if (users.length) {
    await db.photo_checks.deleteMany({ where: { user_id: { in: users } } })
    await db.profiles.deleteMany({ where: { id: { in: users } } })
    await db.user.deleteMany({ where: { id: { in: users } } })
  }
  await closeDb()
})

beforeEach(() => jest.clearAllMocks())

const bucketHost = `https://${process.env.TIGRIS_BUCKET || "blendn-media"}.fly.storage.tigris.dev`
const CLEAN = { checked: true, result: null }
const HIDE = { checked: true, result: { action: "hide" } }

/** Someone whose profile shows one photo, `kept`; every other URL is one they removed from it. */
async function person() {
  const id = await makeUser("own-delete")
  users.push(id)
  await onboard(id)
  const key = (name: string) => `profile/${id}/sealed-1790641297767-cfg6ta-${name}`
  const url = (name: string) => `${bucketHost}/${key(name)}`
  const kept = url("kept.jpg")
  await db.profiles.update({ where: { id }, data: { photos: [kept] } })
  const { email } = await db.user.findUniqueOrThrow({ where: { id }, select: { email: true } })
  const token = signAccessToken(id, email)
  const remove = (photo: string) =>
    deleteRoute.DELETE(
      new NextRequest("http://localhost/api/mobile/uploads/delete", {
        method: "DELETE",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ url: photo }),
      })
    )
  const put = (body: object) =>
    profileRoute.PUT(
      new NextRequest(`http://localhost/api/mobile/profiles/${id}`, {
        method: "PUT",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ userId: id }) }
    )
  return { id, key, url, kept, remove, put }
}

/** Run what the request registered with `after()`, as Next does once the response is sent, even an error one. */
const runAfter = async () => {
  for (const [task] of (after as jest.Mock).mock.calls) await (task as () => Promise<unknown>)()
}

const checkOf = (url: string) =>
  db.photo_checks.findUnique({ where: { url }, select: { checked: true, hidden: true } })

describe("a person's own delete", () => {
  it("leaves a photo moderation could not judge where moderation reaches it, its row unchanged", async () => {
    const { id, url, remove } = await person()
    const photo = url("unjudged.jpg")
    await db.photo_checks.create({ data: { url: photo, user_id: id, checked: false } })

    const res = await remove(photo)

    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ deleted: true })
    expect(await checkOf(photo)).toEqual({ checked: false, hidden: false })
    // Still in the public bucket: neither deleted nor withdrawn out of the vendor's and the sweeper's reach.
    expect(deleteFile).not.toHaveBeenCalled()
    expect(withdrawFromPublic).not.toHaveBeenCalled()
  })

  it("records a photo with no verdict yet as unchecked, so the sweeper judges it, and keeps it", async () => {
    const { url, remove } = await person()
    const photo = url("in-flight.jpg")

    expect((await remove(photo)).status).toBe(200)

    expect(await checkOf(photo)).toEqual({ checked: false, hidden: false })
    expect(deleteFile).not.toHaveBeenCalled()
  })

  it("withdraws a pulled photo instead of deleting the copy its hold keeps", async () => {
    const { id, key, url, remove } = await person()
    const photo = url("pulled.jpg")
    await db.photo_checks.create({ data: { url: photo, user_id: id, checked: true, hidden: true } })

    expect((await remove(photo)).status).toBe(200)

    expect(withdrawFromPublic).toHaveBeenCalledWith(key("pulled.jpg"))
    expect(deleteFile).not.toHaveBeenCalled()
    expect(await checkOf(photo)).toEqual({ checked: true, hidden: true })
  })

  it("withdraws, not deletes, when any spelling of the photo was pulled: rows are per spelling, the object is one", async () => {
    const { id, key, url, remove } = await person()
    const photo = url("two-spellings.jpg")
    await db.photo_checks.createMany({
      data: [
        { url: `${photo}?x=1`, user_id: id, checked: true },
        { url: photo, user_id: id, checked: true, hidden: true },
      ],
    })

    expect((await remove(`${photo}?x=1`)).status).toBe(200)

    expect(withdrawFromPublic).toHaveBeenCalledWith(key("two-spellings.jpg"))
    expect(deleteFile).not.toHaveBeenCalled()
  })

  it("deletes a photo moderation passed (control)", async () => {
    const { id, key, url, remove } = await person()
    const photo = url("passed.jpg")
    await db.photo_checks.create({ data: { url: photo, user_id: id, checked: true } })

    expect((await remove(photo)).status).toBe(200)

    expect(deleteFile).toHaveBeenCalledWith(key("passed.jpg"))
  })

  it("refuses another person's photo with a 403 and touches nothing", async () => {
    const other = await person()
    const { remove } = await person()
    const photo = other.url("theirs.jpg")
    await db.photo_checks.create({ data: { url: photo, user_id: other.id, checked: false } })

    expect((await remove(photo)).status).toBe(403)

    expect(deleteFile).not.toHaveBeenCalled()
    expect(withdrawFromPublic).not.toHaveBeenCalled()
  })
})

describe("the verdict on a photo its owner removed", () => {
  it("deletes it once clean, because the owner asked for it gone", async () => {
    const { id, key, url, remove } = await person()
    const photo = url("later-clean.jpg")
    await remove(photo)
    expect(deleteFile).not.toHaveBeenCalled()
    ;(checkImageContent as jest.Mock).mockResolvedValue(CLEAN)

    await moderateProfilePhoto(photo, id)

    expect(await checkOf(photo)).toEqual({ checked: true, hidden: false })
    expect(deleteFile).toHaveBeenCalledWith(key("later-clean.jpg"))
  })

  it("pulls and holds it on a hide, and never deletes it", async () => {
    const { id, key, url, remove } = await person()
    const photo = url("later-hide.jpg")
    await remove(photo)
    ;(checkImageContent as jest.Mock).mockResolvedValue(HIDE)

    await moderateProfilePhoto(photo, id)

    expect(await checkOf(photo)).toEqual({ checked: true, hidden: true })
    expect(withdrawFromPublic).toHaveBeenCalledWith(key("later-hide.jpg"))
    expect(deleteFile).not.toHaveBeenCalled()
  })

  it("leaves a clean photo the profile still shows (control)", async () => {
    const { id, kept } = await person()
    ;(checkImageContent as jest.Mock).mockResolvedValue(CLEAN)

    await moderateProfilePhoto(kept, id)

    expect(deleteFile).not.toHaveBeenCalled()
  })

  it("never deletes one a concurrent check has just pulled: the hold's copy is made from the public object", async () => {
    const { id, url } = await person()
    const photo = url("raced.jpg")
    await db.photo_checks.create({ data: { url: photo, user_id: id, checked: true, hidden: true } })
    ;(checkImageContent as jest.Mock).mockResolvedValue(CLEAN)

    await moderateProfilePhoto(photo, id)

    expect(deleteFile).not.toHaveBeenCalled()
    expect(await checkOf(photo)).toEqual({ checked: true, hidden: true })
  })

  it("compares by object, not by spelling: a ?query variant of a pulled photo never deletes it", async () => {
    const { id, url, remove } = await person()
    const photo = url("pulled-variant.jpg")
    // Pulled, and its withdrawal failed: the public object is still the only copy.
    await db.photo_checks.create({ data: { url: photo, user_id: id, checked: true, hidden: true } })
    const variant = `${photo}?x=1`

    expect((await remove(variant)).status).toBe(200)
    ;(checkImageContent as jest.Mock).mockResolvedValue(CLEAN)
    await moderateProfilePhoto(variant, id)

    expect(deleteFile).not.toHaveBeenCalled()
  })

  it("compares by object, not by spelling: a ?query variant of a photo the profile shows never deletes it", async () => {
    const { id, kept } = await person()
    ;(checkImageContent as jest.Mock).mockResolvedValue(CLEAN)

    await moderateProfilePhoto(`${kept}?x=1`, id)

    expect(deleteFile).not.toHaveBeenCalled()
  })

  it("leaves a clean photo that is still the blur", async () => {
    const { id, url } = await person()
    const photo = url("blur.jpg")
    await db.profiles.update({ where: { id }, data: { blur_photo: photo } })
    ;(checkImageContent as jest.Mock).mockResolvedValue(CLEAN)

    await moderateProfilePhoto(photo, id)

    expect(deleteFile).not.toHaveBeenCalled()
  })

  it("keeps it on the unchecked list when the delete fails, so the next pass deletes it", async () => {
    const { id, key, url, remove } = await person()
    const photo = url("delete-fails.jpg")
    await remove(photo)
    ;(checkImageContent as jest.Mock).mockResolvedValue(CLEAN)
    ;(deleteFile as jest.Mock).mockRejectedValueOnce(new Error("storage timeout"))

    await moderateProfilePhoto(photo, id)
    expect(await checkOf(photo)).toEqual({ checked: false, hidden: false })

    await moderateProfilePhoto(photo, id)
    expect(deleteFile).toHaveBeenLastCalledWith(key("delete-fails.jpg"))
    expect(await checkOf(photo)).toEqual({ checked: true, hidden: false })
  })

  it("leaves a clean photo that is still the account image", async () => {
    const { id, url } = await person()
    const photo = url("account-image.jpg")
    await db.user.update({ where: { id }, data: { image: photo } })
    ;(checkImageContent as jest.Mock).mockResolvedValue(CLEAN)

    await moderateProfilePhoto(photo, id)

    expect(deleteFile).not.toHaveBeenCalled()
  })

  it("leaves it when the vendor still could not look (the sweeper asks again)", async () => {
    const { id, url, remove } = await person()
    const photo = url("still-down.jpg")
    await remove(photo)
    ;(checkImageContent as jest.Mock).mockResolvedValue({ checked: false, result: null })

    await moderateProfilePhoto(photo, id)

    expect(await checkOf(photo)).toEqual({ checked: false, hidden: false })
    expect(deleteFile).not.toHaveBeenCalled()
  })
})

/*
 * The save's own check is registered before the profile is written (the PUT,
 * `after(... moderateProfilePhoto ...)`), and Next runs it even when the save
 * then fails. The copy that save sealed is then on no profile. Deleting it on
 * a clean verdict loses nothing the owner can use: the error answer never
 * carries its URL, its source upload is gone (the seal consumes it), and the
 * app drops the tile, so a retry is a new upload and a new seal.
 */
describe("a save that fails after sealing its photo", () => {
  it("leaves a copy nobody can reach, which the clean verdict deletes; the same upload cannot be re-sent, a new one saves", async () => {
    const { id, kept, url, put } = await person()
    const raw = url("raw-upload.jpg").replace("/sealed-1790641297767-cfg6ta-", "/1790641297767-cfg6ta-")
    // Three Tier B changes today: the next one is refused with a 429 after the photo is sealed.
    await db.profiles.update({ where: { id }, data: { work_field: "design", tier_b_changes: [new Date(), new Date(), new Date()] } })

    const refused = await put({ photos: [kept, raw], work_field: "software" })

    expect(refused.status).toBe(429)
    const sealedKey = `profile/${id}/sealed-${mockSealedSources.size}-1790641297767-cfg6ta-raw-upload.jpg`
    const sealedUrl = `${bucketHost}/${sealedKey}`
    expect(JSON.stringify(await refused.json())).not.toContain("sealed-")
    expect((await db.profiles.findUniqueOrThrow({ where: { id }, select: { photos: true } })).photos).toEqual([kept])
    // The save recorded it unchecked before it was refused: the sweeper would come to the same verdict.
    expect(await checkOf(sealedUrl)).toEqual({ checked: false, hidden: false })

    ;(checkImageContent as jest.Mock).mockResolvedValue(CLEAN)
    await runAfter()
    expect(deleteFile).toHaveBeenCalledWith(sealedKey)
    expect(await checkOf(sealedUrl)).toEqual({ checked: true, hidden: false })

    // The app's retry of the same URL fails today, before and after this change: its source went at the seal.
    jest.clearAllMocks()
    const again = await put({ photos: [kept, raw] })
    expect(again.status).toBe(400)

    // What the app does instead: a new upload, which saves.
    const fresh = await put({ photos: [kept, raw.replace("raw-upload", "raw-upload-2")] })
    expect(fresh.status).toBe(200)
    const saved = (await db.profiles.findUniqueOrThrow({ where: { id }, select: { photos: true } })).photos
    expect(saved).toHaveLength(2)
    expect(after).toHaveBeenCalled()
    ;(checkImageContent as jest.Mock).mockResolvedValue(CLEAN)
    await runAfter()
    expect(deleteFile).not.toHaveBeenCalled()
  })
})

describe("a save that throws after sealing its photo (a 500 from the profile write)", () => {
  it("deletes the copy nothing names on the clean verdict", async () => {
    const { id, kept, url, put } = await person()
    const raw = url("thrown.jpg").replace("/sealed-1790641297767-cfg6ta-", "/1790641297767-cfg6ta-")
    const write = jest.spyOn(appDb.profiles, "upsert").mockRejectedValueOnce(new Error("write failed"))

    expect((await put({ photos: [kept, raw] })).status).toBe(500)
    write.mockRestore()
    const sealedKey = `profile/${id}/sealed-${mockSealedSources.size}-1790641297767-cfg6ta-thrown.jpg`

    ;(checkImageContent as jest.Mock).mockResolvedValue(CLEAN)
    await runAfter()
    expect(deleteFile).toHaveBeenCalledWith(sealedKey)
  })

  it("keeps it when the write got as far as mirroring it to User.image: something still shows it", async () => {
    const { id, kept, url, put } = await person()
    const raw = url("thrown-primary.jpg").replace("/sealed-1790641297767-cfg6ta-", "/1790641297767-cfg6ta-")
    const write = jest.spyOn(appDb.profiles, "upsert").mockRejectedValueOnce(new Error("write failed"))

    expect((await put({ photos: [raw, kept] })).status).toBe(500)
    write.mockRestore()
    const sealedKey = `profile/${id}/sealed-${mockSealedSources.size}-1790641297767-cfg6ta-thrown-primary.jpg`
    expect((await db.user.findUniqueOrThrow({ where: { id }, select: { image: true } })).image).toBe(`${bucketHost}/${sealedKey}`)
    expect(after).toHaveBeenCalled()

    ;(checkImageContent as jest.Mock).mockResolvedValue(CLEAN)
    await runAfter()
    expect(deleteFile).not.toHaveBeenCalled()
  })
})
