/**
 * An account locked under 18 (D-027) has no photo file at a public address, and
 * one whose lock is lifted has its photos back at the addresses they had.
 *
 * Real rows, and the storage code as it is over two buckets in memory
 * (`support/two-buckets.ts`), so what a test reads back is where a file is.
 */
import { db as appDb } from "@/lib/db"
import { returnPhotos } from "@/lib/under-18-photos"

import { PRIVATE, PUBLIC, refusal, twoBuckets, type StorageCall } from "../support/two-buckets"
import { cleanup, closeDb, db, makeUser, onboard } from "./helpers"

const users: string[] = []
const store = twoBuckets()
beforeEach(() => store.reset())
// A locked account of one test is not the next one's.
afterEach(() => db.profiles.updateMany({ where: { id: { in: users } }, data: { under_18_since: null } }))
afterAll(async () => {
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
