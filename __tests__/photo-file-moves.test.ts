/**
 * A photo file changes bucket under its own key, and the copy it leaves is
 * deleted last: after the new one has been read back and is the same length and
 * type. Whatever fails before that, the file is still where it was.
 */
import { movePhotoToPrivate, movePhotoToPublic } from "@/lib/tigris"
import { PRIVATE, PUBLIC, refusal, twoBuckets, type StorageCall } from "./support/two-buckets"

const KEY = "profile/u1/1790641297767-ab12cd-sealed"
const PHOTO = { bytes: "the bytes of the photo", type: "image/jpeg", cache: "no-cache" }

const store = twoBuckets()
beforeEach(() => store.reset())

describe.each([
  { to: "its public address", move: movePhotoToPublic, source: PRIVATE, target: PUBLIC },
  { to: "the private bucket", move: movePhotoToPrivate, source: PUBLIC, target: PRIVATE },
])(
  "a photo moved to $to",
  ({ move, source, target }) => {
    beforeEach(() => store.put(source, KEY, PHOTO))

    it("keeps its key, bytes, type and cache header, and leaves the old copy only after the new one is read", async () => {
      await expect(move(KEY)).resolves.toBe(true)

      expect(store.get(target, KEY)).toEqual(PHOTO)
      expect(store.get(source, KEY)).toBeUndefined()
      expect(store.calls).toEqual([
        { op: "Head", bucket: source, key: KEY },
        { op: "Copy", bucket: target, key: KEY },
        { op: "Head", bucket: target, key: KEY },
        { op: "Delete", bucket: source, key: KEY },
      ])
    })

    const fail = () => {
      throw refusal("SlowDown", 503)
    }
    const failures: Array<[what: string, op: StorageCall["op"], bucket: string, then: () => void]> = [
      ["the first look", "Head", source, fail],
      ["the copy", "Copy", target, fail],
      ["the read of the copy", "Head", target, fail],
      ["the last delete", "Delete", source, fail],
      ["a copy that is not there when it is read", "Head", target, () => store.remove(target, KEY)],
      ["a copy cut short", "Head", target, () => store.put(target, KEY, { ...PHOTO, bytes: "the bytes" })],
      ["a copy of another type", "Head", target, () => store.put(target, KEY, { ...PHOTO, type: "text/html" })],
    ]
    it.each(failures)("loses nothing on %s, and a second call finishes", async (_what, op, bucket, then) => {
      store.on = (call) => {
        if (call.op === op && call.bucket === bucket) then()
      }
      await expect(move(KEY)).rejects.toThrow()
      expect(store.get(source, KEY)).toEqual(PHOTO)

      store.on = () => undefined
      await expect(move(KEY)).resolves.toBe(true)
      expect(store.get(target, KEY)).toEqual(PHOTO)
      expect(store.get(source, KEY)).toBeUndefined()
    })

    it("says there was nothing to move, and changes nothing, when the file is not there", async () => {
      store.remove(source, KEY)
      store.put(target, KEY, PHOTO)

      await expect(move(KEY)).resolves.toBe(false)
      expect(store.get(target, KEY)).toEqual(PHOTO)
      expect(store.calls.map((c) => c.op)).toEqual(["Head"])
    })
  }
)

it.each(["claims/u1/licence.pdf", "chat/sealed/0b8f0c1e-0000-4000-8000-000000000000"])(
  "a file of a private folder (%s) is never moved to a public address",
  async (key) => {
    store.put(PRIVATE, key, PHOTO)

    await expect(movePhotoToPublic(key)).rejects.toThrow(/public/)
    expect(store.keys(PUBLIC)).toEqual([])
    expect(store.get(PRIVATE, key)).toEqual(PHOTO)
  }
)
