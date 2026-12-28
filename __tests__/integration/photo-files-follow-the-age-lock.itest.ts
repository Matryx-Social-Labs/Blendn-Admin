/**
 * An account locked under 18 (D-027) has no photo file at a public address, and
 * one whose lock is lifted has its photos back at the addresses they had.
 *
 * Real rows, and the storage code as it is over two buckets in memory
 * (`support/two-buckets.ts`), so what a test reads back is where a file is.
 */
import { db as appDb } from "@/lib/db"
import { pullPhoto } from "@/lib/photos"
import { returnPhotos } from "@/lib/under-18-photos"
import { correctRun } from "@/scripts/under-18-accounts"

import { PRIVATE, PUBLIC, refusal, twoBuckets, type StorageCall } from "../support/two-buckets"
import { cleanup, closeDb, db, makeUser, onboard } from "./helpers"

const users: string[] = []
const store = twoBuckets()
beforeEach(() => store.reset())
// A locked account of one test is not the next one's.
afterEach(() => db.profiles.updateMany({ where: { id: { in: users } }, data: { under_18_since: null } }))
afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { resource_id: { in: users } } })
  await db.photo_checks.deleteMany({ where: { user_id: { in: users } } })
  await cleanup(users, [])
  await closeDb()
})

const HOUR_AGO = new Date(Date.now() - 3_600_000)
const file = (name: string) => ({ bytes: `the bytes of ${name}`, type: "image/jpeg", cache: "no-cache" })

/** Someone with three photos, a blurred copy and an avatar, judged and passed, their files in `bucket`. */
async function person(label: string, bucket: string, lockedSince: Date | null = null) {
  const id = await makeUser(label)
  users.push(id)
  await onboard(id)
  const key = (name: string) => `profile/${id}/1790641297767-ab12cd-${name}`
  const url = (name: string) => `https://${PUBLIC}.fly.storage.tigris.dev/${key(name)}`
  await db.profiles.update({
    where: { id },
    data: { photos: ["main", "second", "third"].map(url), blur_photo: url("blur"), under_18_since: lockedSince },
  })
  await db.user.update({ where: { id }, data: { image: url("avatar") } })
  const names = ["avatar", "blur", "main", "second", "third"]
  await db.photo_checks.createMany({ data: names.map((n) => ({ url: url(n), user_id: id, checked: true, created_at: HOUR_AGO })) })
  for (const name of names) store.put(bucket, key(name), file(name))
  /** The names of this person's files in a bucket, in order. */
  const filesIn = (b: string) => store.keys(b, `profile/${id}/`).map((k) => k.split("-ab12cd-")[1])
  return { id, key, url, names, filesIn }
}
type Person = Awaited<ReturnType<typeof person>>

/** Every call of this kind on this file fails, as a storage that is slow does. */
const failing = (op: StorageCall["op"], bucket: string, key: string) => (call: StorageCall) => {
  if (call.op === op && call.bucket === bucket && call.key === key) throw refusal("SlowDown", 503)
}
const bytesOf = (p: Person, bucket: string) => p.filesIn(bucket).map((name) => store.get(bucket, p.key(name)))

describe("the way back, for an account that is not locked any more", () => {
  it("puts the photos, the blurred copy and the avatar back as they were, and nothing else", async () => {
    const p = await person("back", PRIVATE)
    const other = await person("back-other", PRIVATE, new Date())
    // One moderation pulled, still named by a save that raced the pull; and an upload no row names.
    store.put(PRIVATE, p.key("pulled"), file("pulled"))
    store.put(PRIVATE, p.key("upload"), file("upload"))
    await db.profiles.update({ where: { id: p.id }, data: { photos: { push: p.url("pulled") } } })
    await db.photo_checks.create({ data: { url: p.url("pulled"), user_id: p.id, checked: true, hidden: true } })

    const back = await returnPhotos(p.id)

    expect(back.failed).toEqual([])
    expect([...back.returned].sort()).toEqual(p.names.map(p.key))
    expect(p.filesIn(PUBLIC)).toEqual(p.names)
    expect(bytesOf(p, PUBLIC)).toEqual(p.names.map(file))
    expect(p.filesIn(PRIVATE)).toEqual(["pulled", "upload"])
    expect(other.filesIn(PUBLIC)).toEqual([])
    expect(other.filesIn(PRIVATE)).toEqual(other.names)
  })

  it("names the one that did not come back and keeps it, brings the others, and finishes on a second try", async () => {
    const p = await person("back-half", PRIVATE)
    store.on = failing("Copy", PUBLIC, p.key("second"))

    const first = await returnPhotos(p.id)

    expect(first.failed).toEqual([expect.stringContaining(p.key("second"))])
    expect(p.filesIn(PUBLIC)).toEqual(["avatar", "blur", "main", "third"])
    expect(bytesOf(p, PRIVATE)).toEqual([file("second")])

    store.on = () => undefined
    expect(await returnPhotos(p.id)).toEqual({ returned: [p.key("second")], failed: [] })
    expect(p.filesIn(PUBLIC)).toEqual(p.names)
    expect(p.filesIn(PRIVATE)).toEqual([])
  })

  it("is silent on a file that never left, and names one that is in neither bucket", async () => {
    const p = await person("back-mixed", PUBLIC)
    store.remove(PUBLIC, p.key("third"))

    const back = await returnPhotos(p.id)

    expect(back.returned).toEqual([])
    expect(back.failed).toEqual([expect.stringContaining(p.key("third"))])
    expect(p.filesIn(PUBLIC)).toEqual(["avatar", "blur", "main", "second"])
  })

  it("brings nothing back for an account locked again", async () => {
    const p = await person("back-relocked", PRIVATE, new Date())

    const back = await returnPhotos(p.id)

    expect(back.returned).toEqual([])
    expect(back.failed).toHaveLength(p.names.length)
    expect(p.filesIn(PRIVATE)).toEqual(p.names)
    expect(p.filesIn(PUBLIC)).toEqual([])
  })

  it("leaves a photo private that moderation pulls while it is on its way", async () => {
    const p = await person("back-pulled", PRIVATE)
    let pulled = false
    store.on = async (call) => {
      if (pulled || call.op !== "Copy" || call.key !== p.key("second")) return
      pulled = true
      // The whole pull, which finds nothing public to withdraw yet.
      await pullPhoto(p.url("second"), p.id)
    }

    const back = await returnPhotos(p.id)

    expect(pulled).toBe(true)
    expect(back.failed).toEqual([expect.stringContaining(p.key("second"))])
    expect(p.filesIn(PUBLIC)).toEqual(["avatar", "blur", "main", "third"])
    expect(bytesOf(p, PRIVATE)).toEqual([file("second")])
  })

  it("publishes nothing of an account that is deleted while it runs", async () => {
    const p = await person("back-deleted", PRIVATE)
    let deleted = false
    store.on = async (call) => {
      if (deleted || call.op !== "Copy") return
      deleted = true
      await db.user.update({ where: { id: p.id }, data: { deletedAt: new Date() } })
    }

    const back = await returnPhotos(p.id)

    expect(deleted).toBe(true)
    expect(back.returned).toEqual([])
    expect(p.filesIn(PUBLIC)).toEqual([])
    // The one on its way came back; the others were never copied.
    expect(store.calls.filter((c) => c.op === "Copy" && c.bucket === PUBLIC)).toHaveLength(1)
  })

  it("answers with the account's id, and does not throw, when its row cannot be read", async () => {
    const p = await person("back-noread", PRIVATE)
    const spy = jest.spyOn(appDb.profiles, "findUnique").mockRejectedValueOnce(new Error("database went away"))
    try {
      expect(await returnPhotos(p.id)).toEqual({ returned: [], failed: [expect.stringContaining(p.id)] })
    } finally {
      spy.mockRestore()
    }
    expect(p.filesIn(PRIVATE)).toEqual(p.names)
  })
})

describe("--correct, a birth date put right by staff", () => {
  const correction = async (userId: string, dateOfBirth = "1995-06-15") => {
    const id = await makeUser("photos-admin", "app_admin")
    users.push(id)
    const by = `${id}@matrixsociallabs.com`
    await db.user.update({ where: { id }, data: { email: by } })
    return { userId, dateOfBirth, by }
  }

  it("moves no file before the lifted lock has committed, then brings the photos back", async () => {
    const p = await person("correct", PRIVATE, HOUR_AGO)
    // Read on another connection, so what it sees is what has committed.
    const stamps: Array<Date | null> = []
    store.on = async () => {
      stamps.push((await db.profiles.findUniqueOrThrow({ where: { id: p.id }, select: { under_18_since: true } })).under_18_since)
    }

    const back = await correctRun(db, await correction(p.id), new Date())

    expect(back.failed).toEqual([])
    expect(p.filesIn(PUBLIC)).toEqual(p.names)
    expect(stamps.length).toBeGreaterThan(0)
    expect(stamps.every((stamp) => stamp === null)).toBe(true)
  })

  it("finishes what the first run left when the same command is run again", async () => {
    const p = await person("correct-again", PRIVATE, HOUR_AGO)
    const command = await correction(p.id)
    store.on = failing("Delete", PRIVATE, p.key("main"))
    expect((await correctRun(db, command, new Date())).failed).toEqual([expect.stringContaining(p.key("main"))])

    store.on = () => undefined
    expect(await correctRun(db, command, new Date())).toEqual({ returned: [p.key("main")], failed: [] })
    expect(bytesOf(p, PUBLIC)).toEqual(p.names.map(file))
    expect(p.filesIn(PRIVATE)).toEqual([])
  })

  it("touches no file when the correction is refused", async () => {
    const p = await person("correct-refused", PRIVATE, HOUR_AGO)

    await expect(correctRun(db, await correction(p.id, "1995-02-30"), new Date())).rejects.toThrow(/real date/)

    expect(store.calls).toEqual([])
    expect(p.filesIn(PRIVATE)).toEqual(p.names)
  })
})
