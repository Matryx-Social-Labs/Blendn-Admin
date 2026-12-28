/**
 * An account locked under 18 (D-027) has no photo file at a public address, and
 * one whose lock is lifted has its photos back at the addresses they had.
 *
 * Real rows, and the storage code as it is over two buckets in memory
 * (`support/two-buckets.ts`), so what a test reads back is where a file is.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
jest.mock("next/server", () => ({ ...jest.requireActual("next/server"), after: jest.fn() }))
jest.mock("@/lib/moderation/openai-moderation", () => ({
  ...jest.requireActual("@/lib/moderation/openai-moderation"),
  checkImageContent: jest.fn(),
}))
import { after, NextRequest } from "next/server"

import { eraseAccount } from "@/lib/account-erasure"
import { db as appDb } from "@/lib/db"
import * as heartbeat from "@/lib/heartbeat"
import { logger } from "@/lib/logger"
import { signAccessToken } from "@/lib/mobile-auth"
import { checkImageContent } from "@/lib/moderation/openai-moderation"
import { startPhotoModerationSweeper, stopPhotoModerationSweeper, sweepUnmoderatedPhotos } from "@/lib/photo-sweeper"
import { pullPhoto } from "@/lib/photos"
import * as retained from "@/lib/retained-media"
import { returnPhotos, withdrawLockedPhotos, withdrawPhotos } from "@/lib/under-18-photos"
import { correctRun } from "@/scripts/under-18-accounts"

import { PRIVATE, PUBLIC, refusal, twoBuckets, type StorageCall } from "../support/two-buckets"
import { cleanup, closeDb, db, makeUser, onboard } from "./helpers"

// eslint-disable-next-line @typescript-eslint/no-require-imports
const profileRoute = require("@/app/api/mobile/profiles/[userId]/route") as typeof import("@/app/api/mobile/profiles/[userId]/route")

const users: string[] = []
const store = twoBuckets()
beforeEach(() => store.reset())
// A locked account of one test is not the next one's.
afterEach(() => db.profiles.updateMany({ where: { id: { in: users } }, data: { under_18_since: null } }))
afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { resource_id: { in: users } } })
  await db.deleted_account_records.deleteMany({ where: { user_id: { in: users } } })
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
const lift = (id: string) => db.profiles.update({ where: { id }, data: { under_18_since: null } })
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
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

  it.each([
    ["before its public copy is there", "Copy", PUBLIC],
    ["when its private copy is about to go", "Delete", PRIVATE],
  ])("keeps the private copy of a photo moderation pulls while it is on its way, %s", async (_, op, bucket) => {
    const p = await person("back-pulled", PRIVATE)
    let pull: Promise<void> | undefined
    store.on = async (call) => {
      if (pull || call.op !== op || call.bucket !== bucket || call.key !== p.key("second")) return
      // As much of the pull as can happen here; it is not over until the photo has arrived.
      pull = pullPhoto(p.url("second"), p.id)
      await Promise.race([pull, sleep(1_000)])
    }

    await returnPhotos(p.id)
    expect(pull).toBeDefined()
    await pull

    expect(store.get(PRIVATE, p.key("second"))).toEqual(file("second"))
    expect(p.filesIn(PUBLIC)).not.toContain("second")
    expect(await db.photo_checks.findUnique({ where: { url: p.url("second") }, select: { hidden: true } })).toEqual({ hidden: true })
  })

  it.each([
    ["", false],
    [", also when the public copy could not be read back", true],
  ])("leaves a photo private when the account is locked again while it is on its way%s", async (_, unreadable) => {
    const p = await person("back-relocked-midway", PRIVATE)
    let locked = false
    let refused = !unreadable
    store.on = async (call) => {
      if (call.key !== p.key("second") || call.bucket !== PUBLIC) return
      if (call.op === "Copy" && !locked) {
        locked = true
        await db.profiles.update({ where: { id: p.id }, data: { under_18_since: new Date() } })
      } else if (call.op === "Head" && !refused) {
        refused = true
        throw refusal("SlowDown", 503)
      }
    }

    const back = await returnPhotos(p.id)

    expect([locked, refused]).toEqual([true, true])
    expect(back.returned).toEqual([p.key("main")])
    expect(back.failed).toEqual(["second", "third", "blur", "avatar"].map((n) => expect.stringContaining(p.key(n))))
    expect(p.filesIn(PUBLIC)).toEqual(["main"])
    expect(bytesOf(p, PRIVATE)).toEqual(["avatar", "blur", "second", "third"].map(file))
  })

  it("leaves a photo private when it cannot be asked, after the move, whether it may be public", async () => {
    const p = await person("back-doubt", PRIVATE)
    let copied = false
    store.on = (call) => {
      if (call.op === "Copy" && call.bucket === PUBLIC && call.key === p.key("second")) copied = true
    }
    const read = retained.retainedProfilePhotoKeys
    const spy = jest.spyOn(retained, "retainedProfilePhotoKeys").mockImplementation(async (...args) => {
      if (!copied) return read(...args)
      copied = false
      throw new Error("database went away")
    })
    try {
      expect((await returnPhotos(p.id)).failed).toEqual([expect.stringContaining(p.key("second"))])
    } finally {
      spy.mockRestore()
    }
    expect(p.filesIn(PUBLIC)).toEqual(["avatar", "blur", "main", "third"])
    expect(bytesOf(p, PRIVATE)).toEqual([file("second")])
  })

  it("leaves a public photo public when there was nothing to move and it cannot be asked about", async () => {
    const p = await person("back-doubt-public", PUBLIC)
    const read = retained.retainedProfilePhotoKeys
    let asked = 0
    const spy = jest.spyOn(retained, "retainedProfilePhotoKeys").mockImplementation(async (...args) => {
      // Once for the account, once before the first photo's move, and this is the one after it.
      if (++asked === 3) throw new Error("database went away")
      return read(...args)
    })
    try {
      expect(await returnPhotos(p.id)).toEqual({ returned: [], failed: [] })
    } finally {
      spy.mockRestore()
    }
    expect(asked).toBeGreaterThan(3)
    expect(p.filesIn(PUBLIC)).toEqual(p.names)
  })

  it("takes a photo out of the public bucket whose pull was recorded and did not get further", async () => {
    const p = await person("back-pull-stopped", PUBLIC)
    await db.photo_checks.update({ where: { url: p.url("second") }, data: { hidden: true } })

    expect(await returnPhotos(p.id)).toEqual({ returned: [], failed: [] })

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

  it("changes nothing where the storage variables are not set, and says so", async () => {
    const p = await person("correct-nostorage", PRIVATE, HOUR_AGO)
    const command = await correction(p.id)
    const endpoint = process.env.TIGRIS_ENDPOINT
    delete process.env.TIGRIS_ENDPOINT
    try {
      await expect(correctRun(db, command, new Date())).rejects.toThrow(/TIGRIS_/)
    } finally {
      process.env.TIGRIS_ENDPOINT = endpoint
    }

    expect(await db.profiles.findUniqueOrThrow({ where: { id: p.id }, select: { under_18_since: true } })).toEqual({ under_18_since: HOUR_AGO })
  })
})

describe("the withdrawal, for a locked account", () => {
  it("takes every file under the account's own prefix out of the public bucket at once, judged or not, named or not", async () => {
    const p = await person("out", PUBLIC, new Date())
    const other = await person("out-other", PUBLIC)
    // One the vendor could not look at yet, one no check was ever recorded for, and an upload no row names.
    await db.photo_checks.update({ where: { url: p.url("second") }, data: { checked: false } })
    await db.photo_checks.delete({ where: { url: p.url("third") } })
    store.put(PUBLIC, p.key("upload"), file("upload"))
    const everything = [...p.names, "upload"]
    // Whether the third was on the list to be judged when the first file moved.
    let listed: number | undefined
    store.on = async (call) => {
      if (call.op === "Copy") listed ??= await db.photo_checks.count({ where: { url: p.url("third"), checked: false } })
    }

    expect(await withdrawPhotos(p.id)).toEqual({ moved: everything.length, failed: 0 })
    expect(listed).toBe(1)

    expect(p.filesIn(PUBLIC)).toEqual([])
    expect(p.filesIn(PRIVATE)).toEqual(everything)
    expect(bytesOf(p, PRIVATE)).toEqual(everything.map(file))
    expect(other.filesIn(PUBLIC)).toEqual(other.names)
    // Still to be judged, both of them, and the row still names what it named.
    const unjudged = await db.photo_checks.findMany({ where: { user_id: p.id, checked: false }, orderBy: { url: "asc" }, select: { url: true } })
    expect(unjudged.map((c) => c.url)).toEqual([p.url("second"), p.url("third")])
    expect(await db.profiles.findUniqueOrThrow({ where: { id: p.id }, select: { photos: true, blur_photo: true } })).toEqual({
      photos: ["main", "second", "third"].map(p.url),
      blur_photo: p.url("blur"),
    })
  })

  it("counts the one that did not move, takes the others, and finishes on a second try", async () => {
    const p = await person("out-half", PUBLIC, new Date())
    store.on = failing("Copy", PRIVATE, p.key("main"))

    expect(await withdrawPhotos(p.id)).toEqual({ moved: p.names.length - 1, failed: 1 })
    expect(bytesOf(p, PUBLIC)).toEqual([file("main")])

    store.on = () => undefined
    expect(await withdrawPhotos(p.id)).toEqual({ moved: 1, failed: 0 })
    expect(p.filesIn(PUBLIC)).toEqual([])
    expect(p.filesIn(PRIVATE)).toEqual(p.names)
  })

  it("leaves an account that is not locked alone", async () => {
    const p = await person("out-adult", PUBLIC)

    expect(await withdrawPhotos(p.id)).toEqual({ moved: 0, failed: 0 })

    expect(p.filesIn(PUBLIC)).toEqual(p.names)
    expect(store.calls.filter((c) => c.op === "Copy" || c.op === "Delete")).toEqual([])
  })

  it("ends with the photos public when the lock is lifted while it runs", async () => {
    const p = await person("out-lifted", PUBLIC, new Date())
    let lifted = false
    store.on = async (call) => {
      // Two files are private by now, and the rest are not.
      if (lifted || call.op !== "Delete" || p.filesIn(PRIVATE).length < 2) return
      lifted = true
      await lift(p.id)
    }

    await withdrawPhotos(p.id)

    expect(lifted).toBe(true)
    // Nothing more left once the lock was gone.
    expect(store.calls.filter((c) => c.op === "Copy" && c.bucket === PRIVATE)).toHaveLength(2)
    expect(p.filesIn(PUBLIC)).toEqual(p.names)
    expect(bytesOf(p, PUBLIC)).toEqual(p.names.map(file))
    expect(p.filesIn(PRIVATE)).toEqual([])
  })

  it("never loses a file to a way back that starts while it is being moved", async () => {
    const p = await person("out-and-back", PUBLIC, new Date())
    let goOn!: () => void
    let reached!: () => void
    const wait = new Promise<void>((resolve) => (goOn = resolve))
    const beforeDelete = new Promise<void>((resolve) => (reached = resolve))
    // The first file is copied and read back, and its public copy is about to go.
    store.on = (call) => {
      if (call.op !== "Delete" || call.bucket !== PUBLIC) return
      reached()
      return wait
    }

    const out = withdrawPhotos(p.id)
    await beforeDelete
    await lift(p.id)
    const back = returnPhotos(p.id)
    await Promise.race([back, sleep(1_000)])
    goOn()
    await Promise.all([out, back])

    expect(p.filesIn(PUBLIC)).toEqual(p.names)
    expect(bytesOf(p, PUBLIC)).toEqual(p.names.map(file))
  })

  it("leaves nothing in either bucket but what moderation holds, once the account is erased", async () => {
    const p = await person("out-erased", PUBLIC, new Date())
    store.put(PRIVATE, p.key("pulled"), file("pulled"))
    await db.photo_checks.create({ data: { url: p.url("pulled"), user_id: p.id, checked: true, hidden: true } })
    await withdrawPhotos(p.id)
    expect(p.filesIn(PRIVATE)).toEqual([...p.names, "pulled"].sort())

    const deferred: Promise<void>[] = []
    await eraseAccount(p.id, { ipAddress: "itest", defer: (task) => void deferred.push(task()) })
    await Promise.all(deferred)

    expect(p.filesIn(PUBLIC)).toEqual([])
    expect(p.filesIn(PRIVATE)).toEqual(["pulled"])
  })
})

describe("an under-18 age entered on the profile", () => {
  const enterAge = async (p: Person) => {
    const { email } = await db.user.findUniqueOrThrow({ where: { id: p.id }, select: { email: true } })
    return profileRoute.PUT(
      new NextRequest(`http://localhost/api/mobile/profiles/${p.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json", authorization: `Bearer ${signAccessToken(p.id, email)}` },
        body: JSON.stringify({ age: 16 }),
      }),
      { params: Promise.resolve({ userId: p.id }) }
    )
  }
  const stampOf = async (id: string) =>
    (await db.profiles.findUniqueOrThrow({ where: { id }, select: { under_18_since: true } })).under_18_since
  /** What the route left to run after its answer. */
  const afterTheAnswer = async () => {
    for (const [task] of (after as jest.Mock).mock.calls) await task()
  }
  beforeEach(() => (after as jest.Mock).mockClear())

  it("is answered without waiting for a storage that never answers, and the files go after the answer", async () => {
    const p = await person("put", PUBLIC)
    store.on = () => new Promise<void>(() => undefined)

    const answer = await Promise.race([enterAge(p), sleep(3_000).then(() => null)])

    expect(answer?.status).toBe(403)
    expect(((await answer?.json()) as { reasonCode: string }).reasonCode).toBe("AGE_RESTRICTED")
    expect(await stampOf(p.id)).not.toBeNull()
    expect(p.filesIn(PUBLIC)).toEqual(p.names)

    store.on = () => undefined
    await afterTheAnswer()
    expect(p.filesIn(PUBLIC)).toEqual([])
    expect(p.filesIn(PRIVATE)).toEqual(p.names)
  })

  it("stands when the storage is down: the account is locked, and nothing is thrown after the answer", async () => {
    const p = await person("put-down", PUBLIC)
    store.on = () => {
      throw refusal("InternalError", 500)
    }

    expect((await enterAge(p)).status).toBe(403)
    await expect(afterTheAnswer()).resolves.toBeUndefined()

    expect(await stampOf(p.id)).not.toBeNull()
    expect(p.filesIn(PUBLIC)).toEqual(p.names)
  })
})

describe("the pass over every locked account", () => {
  // Nobody is left to take, so the next test starts from the oldest stamp again.
  afterEach(() => withdrawLockedPhotos(1_000))
  const DAY = 86_400_000
  const LONG_AGO = Date.UTC(2001, 0, 1)

  it("takes the accounts locked longest ago first, up to its limit, and the others on the next one", async () => {
    const third = await person("pass-3", PUBLIC, new Date(LONG_AGO + 2 * DAY))
    const first = await person("pass-1", PUBLIC, new Date(LONG_AGO))
    const second = await person("pass-2", PUBLIC, new Date(LONG_AGO + DAY))
    const adult = await person("pass-adult", PUBLIC)
    const gone = await person("pass-deleted", PUBLIC, new Date(LONG_AGO - DAY))
    await db.user.update({ where: { id: gone.id }, data: { deletedAt: new Date() } })

    await withdrawLockedPhotos(2)
    expect([first, second, third].map((p) => p.filesIn(PUBLIC).length)).toEqual([0, 0, third.names.length])

    await withdrawLockedPhotos(2)
    expect(third.filesIn(PUBLIC)).toEqual([])
    expect(third.filesIn(PRIVATE)).toEqual(third.names)
    // Not locked; and a deleted account's files are the deletion's to erase, also when it is asked for by name.
    await withdrawPhotos(gone.id)
    expect([adult, gone].map((p) => p.filesIn(PRIVATE))).toEqual([[], []])

    // Once a pass has reached the last one, the next starts from the first again.
    await withdrawLockedPhotos(1_000)
    store.put(PUBLIC, first.key("upload"), file("upload"))
    await withdrawLockedPhotos(1)
    expect(first.filesIn(PUBLIC)).toEqual([])
  })

  it("stops after the account in hand when its time is up, and the next one goes on from there", async () => {
    const first = await person("pass-slow-1", PUBLIC, new Date(LONG_AGO))
    const second = await person("pass-slow-2", PUBLIC, new Date(LONG_AGO + DAY))

    await withdrawLockedPhotos(2, 0)
    expect([first, second].map((p) => p.filesIn(PUBLIC).length)).toEqual([0, second.names.length])

    await withdrawLockedPhotos(2, 0)
    expect(second.filesIn(PUBLIC)).toEqual([])
  })

  it("says what it did in one line of counts, with nobody's id or file in it", async () => {
    const p = await person("pass-line", PUBLIC, new Date(LONG_AGO))
    store.on = failing("Copy", PRIVATE, p.key("main"))
    const info = jest.spyOn(logger, "info")
    try {
      await withdrawLockedPhotos(1)
      expect(info.mock.calls).toEqual([[expect.any(String), { accounts: 1, moved: p.names.length - 1, failed: 1 }]])
      expect(JSON.stringify(info.mock.calls)).not.toContain(p.id)
    } finally {
      info.mockRestore()
    }
  })
})

describe("a photo still to be judged when its account was locked", () => {
  const CLEAN = { checked: true, result: null }
  const NO_ANSWER = { checked: false, reason: "error" }
  const HARMFUL = { checked: true, result: { action: "hide", source: "openai_image", categories: { sexual: 0.99 }, confidence: 0.99 } }
  const vendor = checkImageContent as jest.Mock
  const noKey = process.env.OPENAI_API_KEY === undefined
  beforeAll(() => {
    process.env.OPENAI_API_KEY ??= "sk-itest"
  })
  afterAll(() => {
    if (noKey) delete process.env.OPENAI_API_KEY
  })
  beforeEach(() => vendor.mockReset().mockResolvedValue(CLEAN))

  const waiting = (p: Person, ...names: string[]) =>
    db.photo_checks.updateMany({ where: { url: { in: names.map(p.url) } }, data: { checked: false } })
  const checkOf = (p: Person, name: string) => db.photo_checks.findUniqueOrThrow({ where: { url: p.url(name) } })
  /** One run of the sweeper's loop, to its end: the loop beats when it starts, and after a run that worked. */
  const oneRun = async () => {
    const beats = jest.spyOn(heartbeat, "beat")
    startPhotoModerationSweeper()
    try {
      for (let i = 0; i < 100 && beats.mock.calls.length < 2; i++) await sleep(100)
      expect(beats).toHaveBeenCalledTimes(2)
    } finally {
      stopPhotoModerationSweeper()
      beats.mockRestore()
    }
  }
  /** What the vendor was asked to look at for this person. */
  const shown = (p: Person) => vendor.mock.calls.map(([url]) => String(url)).filter((url) => url.includes(p.id))

  it("is shown to the vendor through a signed link of fifteen minutes to the private copy, never at its public address", async () => {
    const p = await person("judge-link", PUBLIC, new Date())
    await waiting(p, "second", "blur")
    // No check was ever recorded for this one.
    await db.photo_checks.delete({ where: { url: p.url("third") } })
    await withdrawPhotos(p.id)

    await sweepUnmoderatedPhotos(new Date(Date.now() + 600_000))

    const links = shown(p).map((url) => new URL(url))
    expect(links.map((l) => l.pathname).sort()).toEqual(["blur", "second", "third"].map((n) => `/${PRIVATE}/${p.key(n)}`))
    expect(links.map((l) => l.searchParams.get("X-Amz-Expires"))).toEqual(["900", "900", "900"])
    expect(links.every((l) => l.searchParams.has("X-Amz-Signature"))).toBe(true)
    // Recorded for the address the profile has, and still private.
    for (const name of ["blur", "second", "third"]) expect(await checkOf(p, name)).toMatchObject({ checked: true, hidden: false })
    expect(p.filesIn(PRIVATE)).toEqual(p.names)
  })

  it("leaves the public bucket in the same run while the vendor is down, and is judged when it answers", async () => {
    const p = await person("judge-down", PUBLIC, new Date(Date.UTC(2001, 0, 1)))
    await waiting(p, "second")
    vendor.mockResolvedValue(NO_ANSWER)

    await oneRun()
    expect(p.filesIn(PUBLIC)).toEqual([])
    expect(bytesOf(p, PRIVATE)).toEqual(p.names.map(file))
    expect(await checkOf(p, "second")).toMatchObject({ checked: false, attempts: 1 })

    vendor.mockResolvedValue(CLEAN)
    await sweepUnmoderatedPhotos()
    expect(await checkOf(p, "second")).toMatchObject({ checked: true, hidden: false })
    expect(shown(p)).toHaveLength(2)
    expect(shown(p)).not.toContain(p.url("second"))
  })

  it("leaves the public bucket where no vendor is set up at all, and stays on the list to be judged", async () => {
    const p = await person("judge-nokey", PUBLIC, new Date(Date.UTC(2001, 0, 1)))
    await waiting(p, "second")
    const key = process.env.OPENAI_API_KEY
    delete process.env.OPENAI_API_KEY
    try {
      await oneRun()
    } finally {
      process.env.OPENAI_API_KEY = key
    }

    expect(p.filesIn(PUBLIC)).toEqual([])
    expect(await checkOf(p, "second")).toMatchObject({ checked: false, attempts: 0 })
  })

  it("does not hold up anybody's verdict when the locked accounts cannot be read", async () => {
    const p = await person("judge-nolist", PUBLIC)
    await waiting(p, "second")
    const list = jest.spyOn(appDb.profiles, "findMany").mockRejectedValueOnce(new Error("database went away"))
    try {
      await oneRun()
    } finally {
      list.mockRestore()
    }

    expect(await checkOf(p, "second")).toMatchObject({ checked: true, hidden: false })
  })

  it("is pulled where it is by a harmful verdict: held as any other, moved nowhere, and not brought back", async () => {
    const p = await person("judge-harmful", PUBLIC, new Date())
    await waiting(p, "second")
    await withdrawPhotos(p.id)
    vendor.mockResolvedValue(HARMFUL)
    store.calls = []

    await sweepUnmoderatedPhotos()

    expect(await checkOf(p, "second")).toMatchObject({ checked: true, hidden: true })
    expect((await db.profiles.findUniqueOrThrow({ where: { id: p.id }, select: { photos: true } })).photos).toEqual(["main", "third"].map(p.url))
    expect(store.calls.filter((c) => c.op === "Delete")).toEqual([])
    expect(bytesOf(p, PRIVATE)).toEqual(p.names.map(file))
    expect(p.filesIn(PUBLIC)).toEqual([])
    const held = await db.audit_logs.findMany({ where: { resource_id: p.id, action: "moderation.sexual_image_hold" }, select: { details: true } })
    expect(held).toEqual([{ details: expect.objectContaining({ objectKey: p.key("second") }) }])

    await lift(p.id)
    expect((await returnPhotos(p.id)).failed).toEqual([])
    // The pull made the main photo the avatar, so the avatar's old file is named by nothing.
    expect(p.filesIn(PUBLIC)).toEqual(["blur", "main", "third"])
    expect(p.filesIn(PRIVATE)).toEqual(["avatar", "second"])
  })

  it("is pulled the same when it is the avatar and not one of the photos: the first photo is the avatar now", async () => {
    const p = await person("judge-avatar", PUBLIC, new Date())
    await waiting(p, "avatar")
    await withdrawPhotos(p.id)
    vendor.mockResolvedValue(HARMFUL)

    await sweepUnmoderatedPhotos()

    expect(await checkOf(p, "avatar")).toMatchObject({ checked: true, hidden: true })
    expect(await db.user.findUniqueOrThrow({ where: { id: p.id }, select: { image: true, profile: { select: { photos: true } } } })).toEqual({
      image: p.url("main"),
      profile: { photos: ["main", "second", "third"].map(p.url) },
    })
    await lift(p.id)
    expect((await returnPhotos(p.id)).failed).toEqual([])
    expect(p.filesIn(PRIVATE)).toEqual(["avatar"])
  })

  it("stays on the list when it is the avatar and its file is in neither bucket for a moment", async () => {
    const p = await person("judge-avatar-away", PRIVATE)
    await waiting(p, "avatar")
    store.remove(PRIVATE, p.key("avatar"))

    await sweepUnmoderatedPhotos()

    expect(await checkOf(p, "avatar")).toMatchObject({ checked: false })
  })

  it("waits for the next run when storage cannot say whether the private copy is there", async () => {
    const p = await person("judge-unknown", PRIVATE, new Date())
    await waiting(p, "second")
    // Named by nothing any more, so only the storage's answer keeps it on the list.
    await db.profiles.update({ where: { id: p.id }, data: { photos: ["main", "third"].map(p.url) } })
    store.on = (call) => {
      if (call.op === "Head" && call.bucket === PRIVATE) throw refusal("InternalError", 500)
    }

    await sweepUnmoderatedPhotos()

    expect(shown(p)).toEqual([])
    expect(await checkOf(p, "second")).toMatchObject({ checked: false, attempts: 0 })
  })
})
