/**
 * A sexual image that moderation pulls goes to a person (SCRUM-1163, launch gate 9).
 *
 * Every IMAGE hide naming `sexual` or `sexual/minors` pages staff once
 * and leaves a `moderation.sexual_image_hold` audit row, on every path that
 * acts on an image verdict: the profile photo, its blurred copy, a Lobby photo.
 *
 * The page leaves the platform: a fixed sentence, the storage key, the user id
 * and the dashboard link, nothing else. It and the audit row come after the
 * pull and can never undo it.
 */
jest.mock("@/lib/tigris", () => ({
  ownedPhotoKey: jest.fn(),
  sealedChatKey: jest.fn(),
  readableUrl: jest.fn(async (u: string) => `${u}?signed`),
  withdrawFromPublic: jest.fn().mockResolvedValue(undefined),
  deleteFile: jest.fn().mockResolvedValue(undefined),
  sealUpload: jest.fn(),
}))
jest.mock("@/lib/moderation/openai-moderation", () => ({ checkImageContent: jest.fn(), checkTextContent: jest.fn() }))
jest.mock("@/lib/photo-checks", () => ({
  recordPhotoCheck: jest.fn().mockResolvedValue(undefined),
  recordPhotoPulled: jest.fn().mockResolvedValue(undefined),
  notePulledProfilePhoto: jest.fn().mockResolvedValue(undefined),
}))
jest.mock("@/lib/staff-alert", () => ({ notifyStaff: jest.fn(), pageStaff: jest.fn() }))
jest.mock("@/lib/audit-log", () => ({ auditInTx: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/email", () => ({ dashboardUrl: () => "https://dash.test" }))
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }))
jest.mock("@/lib/db", () => ({
  db: {
    profiles: { findUnique: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    user: { update: jest.fn() },
    board_posts: { findUnique: jest.fn(), updateMany: jest.fn() },
    photo_checks: { findUnique: jest.fn() },
    audit_logs: { create: jest.fn() },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(jest.requireMock("@/lib/db").db)),
  },
}))

import { checkImageContent, type ModerationCheck } from "@/lib/moderation/openai-moderation"
import { recordPhotoPulled } from "@/lib/photo-checks"
import { ownedPhotoKey, sealedChatKey, withdrawFromPublic } from "@/lib/tigris"
import { notifyStaff, pageStaff } from "@/lib/staff-alert"
import { auditInTx } from "@/lib/audit-log"
import { logger } from "@/lib/logger"
import { db } from "@/lib/db"
import { moderateBlurPhoto, moderateProfilePhoto } from "@/lib/photos"
import { moderateLobbyPhoto } from "@/lib/lobby-photo"
import { holdSexualImage } from "@/lib/moderation/sexual-image-hold"

const USER = "4b8f8a52-7a0e-4c39-9d0b-0a3c2f1e5d11"
const PROFILE_KEY = `profile/${USER}/1764100000000-ab12cd-sealed`
const PROFILE_URL = `https://blendn-media.fly.storage.tigris.dev/${PROFILE_KEY}`
const BLUR_KEY = `profile/${USER}/1764100000001-ef34gh-sealed`
const BLUR_URL = `https://blendn-media.fly.storage.tigris.dev/${BLUR_KEY}`
const POST = "9c1d2e3f-0000-4000-8000-000000000001"
const LOBBY_KEY = "chat/sealed/0f0e0d0c-0b0a-4909-8807-060504030201"
const LOBBY_URL = `https://blendn-media-private.fly.storage.tigris.dev/${LOBBY_KEY}`

const SEXUAL_HIDE: ModerationCheck = {
  checked: true,
  result: { action: "hide", source: "openai_image", categories: { sexual: 0.92 }, confidence: 0.92 },
}
const VIOLENCE_HIDE: ModerationCheck = {
  checked: true,
  result: { action: "hide", source: "openai_image", categories: { violence: 0.9 }, confidence: 0.9 },
}
const SEXUAL_FLAG: ModerationCheck = {
  checked: true,
  result: { action: "flag", source: "openai_image", categories: { sexual: 0.5 }, confidence: 0.5 },
}

const vendor = checkImageContent as jest.Mock
const page = pageStaff as jest.Mock
const audit = auditInTx as jest.Mock
const pulled = recordPhotoPulled as jest.Mock
const withdraw = withdrawFromPublic as jest.Mock
const lobbyCheck = jest.fn()

/** One image path: how to run it with a verdict, the key it names, and what "pulled" means on it. */
interface ImagePath {
  name: string
  path: "profile" | "blur" | "lobby"
  key: string
  run: (check: ModerationCheck) => Promise<unknown>
  expectPulled: () => void
}

const PATHS: ImagePath[] = [
  {
    name: "profile photo",
    path: "profile",
    key: PROFILE_KEY,
    run: async (check) => {
      vendor.mockResolvedValue(check)
      await moderateProfilePhoto(PROFILE_URL, USER)
    },
    expectPulled: () => {
      expect(pulled).toHaveBeenCalledWith(PROFILE_URL, USER)
      expect(withdraw).toHaveBeenCalledWith(PROFILE_KEY)
    },
  },
  {
    name: "blur photo",
    path: "blur",
    key: BLUR_KEY,
    run: async (check) => {
      vendor.mockResolvedValue(check)
      await moderateBlurPhoto(BLUR_URL, USER)
    },
    expectPulled: () => {
      expect(pulled).toHaveBeenCalledWith(BLUR_URL, USER)
      expect(db.profiles.updateMany).toHaveBeenCalledWith({ where: { id: USER, blur_photo: BLUR_URL }, data: { blur_photo: null } })
      expect(withdraw).toHaveBeenCalledWith(BLUR_KEY)
    },
  },
  {
    name: "Lobby photo",
    path: "lobby",
    key: LOBBY_KEY,
    run: async (check) => {
      lobbyCheck.mockResolvedValue(check)
      await moderateLobbyPhoto(POST, lobbyCheck)
    },
    expectPulled: () => {
      // The vendor fetches the photo from the private bucket: only a signed URL opens it (SCRUM-427).
      expect(lobbyCheck).toHaveBeenCalledWith(`${LOBBY_URL}?signed`, expect.anything())
      expect(db.board_posts.updateMany).toHaveBeenCalledWith({
        where: { id: POST, photo_status: "pending" },
        data: { photo_status: "rejected", photo_checked_at: expect.any(Date) },
      })
    },
  },
]

// The page cooldown is per user in this process: each test starts an hour after the last.
let clock = Date.UTC(2026, 10, 26)
const PAGE_COOLDOWN_MS = 10 * 60 * 1000

beforeEach(() => {
  jest.clearAllMocks()
  clock += 60 * 60 * 1000
  jest.spyOn(Date, "now").mockImplementation(() => clock)
  ;(ownedPhotoKey as jest.Mock).mockImplementation((url: string) => (url === PROFILE_URL ? PROFILE_KEY : url === BLUR_URL ? BLUR_KEY : null))
  ;(sealedChatKey as jest.Mock).mockImplementation((url: string) => (url === LOBBY_URL ? LOBBY_KEY : null))
  ;(db.$queryRaw as unknown as jest.Mock).mockResolvedValue([{ photos: [], cleared_blur: null, was_main: true }])
  ;(db.board_posts.findUnique as jest.Mock).mockResolvedValue({ author_id: USER, photo_url: LOBBY_URL, photo_status: "pending" })
  ;(db.board_posts.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  page.mockResolvedValue("sent")
  audit.mockResolvedValue(undefined)
})

// No key and no user id: the page leaves the platform; the audit row it links to holds both.
const message = (path: string) =>
  `Sexual image pulled (${path}). A person must check it for a minor or a non-consensual image.\nMore from this user in the next 10 minutes go to the audit log only.\nhttps://dash.test/dashboard/audit?action=moderation.sexual_image_hold`
/** Every line the hold logged so far, at any level, as one string. */
const logged = () =>
  JSON.stringify(Object.values(logger).flatMap((f) => (f as jest.Mock).mock.calls.filter(([m]) => String(m).startsWith("Sexual image"))))
const auditEntry = (path: string, key: string, category = "sexual") => ({
  action: "moderation.sexual_image_hold",
  resource: "user",
  resourceId: USER,
  details: { objectKey: key, path, category },
})

describe.each(PATHS)("an image hide naming sexual on the $name", (path) => {
  it("pulls it, pages staff once with the sentence, key, user id and link only, and writes the audit row", async () => {
    await path.run(SEXUAL_HIDE)

    path.expectPulled()
    expect(page).toHaveBeenCalledTimes(1)
    expect(page).toHaveBeenCalledWith(message(path.path))
    expect(audit).toHaveBeenCalledTimes(1)
    // No actor: the platform did this, as for every automated row (lib/audit-log.ts `actsFor`).
    expect(audit).toHaveBeenCalledWith(expect.anything(), auditEntry(path.path, path.key))
  })

  it("pages a body naming neither the storage key nor the user id", async () => {
    await path.run(SEXUAL_HIDE)
    const body = page.mock.calls[0][0] as string
    expect(body).toBe(message(path.path))
    expect(body).not.toContain(path.key)
    expect(body).not.toContain(USER)
  })

  it("goes to the page channel, never the ordinary staff alert (D-032)", async () => {
    await path.run(SEXUAL_HIDE)
    expect(page).toHaveBeenCalledTimes(1)
    expect(notifyStaff).not.toHaveBeenCalled()
  })

  it("pages only after the photo is pulled", async () => {
    await path.run(SEXUAL_HIDE)
    const pullCall = path.path === "lobby" ? (db.board_posts.updateMany as jest.Mock) : withdraw
    expect(pullCall.mock.invocationCallOrder[0]).toBeLessThan(page.mock.invocationCallOrder[0])
  })

  it("a hide for another category (violence) pulls it and pages nobody", async () => {
    await path.run(VIOLENCE_HIDE)
    path.expectPulled()
    expect(page).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it("a sexual score at flag level is judged as today and pages nobody", async () => {
    await path.run(SEXUAL_FLAG)
    expect(page).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it.each(["failed", "unconfigured"])("a page that comes back %s leaves the photo pulled and logs an error", async (result) => {
    page.mockResolvedValue(result)
    await path.run(SEXUAL_HIDE)

    path.expectPulled()
    expect(audit).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith("Sexual image hold: staff were not paged", { path: path.path, result })
    // The audit row holds the key and the user id, so the log carries neither.
    expect(logged()).not.toContain(path.key)
    expect(logged()).not.toContain(USER)
  })

  it("an audit write that fails leaves the photo pulled, still pages, and logs an error naming the user and key", async () => {
    audit.mockRejectedValue(new Error("audit down"))
    await path.run(SEXUAL_HIDE)

    path.expectPulled()
    expect(page).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith("Sexual image hold: audit row not written", { userId: USER, objectKey: path.key, error: "audit down" })
  })

  it("an audit write that fails and a page that is not sent: only the audit line carries the user and key", async () => {
    audit.mockRejectedValue(new Error("audit down"))
    page.mockResolvedValue("unconfigured")
    await path.run(SEXUAL_HIDE)

    expect(logger.error).toHaveBeenCalledWith("Sexual image hold: audit row not written", { userId: USER, objectKey: path.key, error: "audit down" })
    expect(logger.error).toHaveBeenCalledWith("Sexual image hold: staff were not paged", { path: path.path, result: "unconfigured" })
  })
})

describe("holdSexualImage", () => {
  it("never runs for a text verdict naming sexual", async () => {
    await holdSexualImage({ checked: true, result: { ...SEXUAL_HIDE.result!, source: "openai_text" } }, "profile", PROFILE_KEY, USER)
    expect(page).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it("runs for sexual/minors too", async () => {
    await holdSexualImage({ checked: true, result: { action: "hide", source: "openai_image", categories: { "sexual/minors": 0.8 }, confidence: 0.8 } }, "lobby", LOBBY_KEY, USER)
    expect(page).toHaveBeenCalledTimes(1)
    expect(audit).toHaveBeenCalledWith(expect.anything(), auditEntry("lobby", LOBBY_KEY, "sexual/minors"))
  })

  it("never throws: a page that throws is logged, and the call resolves", async () => {
    page.mockRejectedValue(new Error("channel exploded"))
    await expect(holdSexualImage(SEXUAL_HIDE, "profile", PROFILE_KEY, USER)).resolves.toBeUndefined()
    expect(logger.error).toHaveBeenCalledWith("Sexual image hold failed", { userId: USER, objectKey: PROFILE_KEY, error: "channel exploded" })
  })
})

describe("holdSexualImage, the edges", () => {
  const hide = (categories: Record<string, number>): ModerationCheck => ({
    checked: true,
    result: { action: "hide", source: "openai_image", categories, confidence: 0.9 },
  })

  it("another category's hide that also names sexual pages, and sexual/minors is the category it records", async () => {
    await holdSexualImage(hide({ violence: 0.9, sexual: 0.45 }), "profile", PROFILE_KEY, USER)
    await holdSexualImage(hide({ sexual: 0.9, "sexual/minors": 0.5 }), "blur", BLUR_KEY, "another-user")
    expect(page).toHaveBeenCalledTimes(2)
    expect(audit.mock.calls.map(([, entry]) => entry.details.category)).toEqual(["sexual", "sexual/minors"])
  })

  it("the staging override's hide pages nobody", async () => {
    await holdSexualImage(hide({ staging_override: 1 }), "profile", PROFILE_KEY, USER)
    expect(page).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it("a key it could not resolve still pages and writes the row, and says so at error", async () => {
    await holdSexualImage(SEXUAL_HIDE, "lobby", null, USER)
    expect(page).toHaveBeenCalledTimes(1)
    expect(audit).toHaveBeenCalledWith(expect.anything(), auditEntry("lobby", null as unknown as string))
    expect(logger.error).toHaveBeenCalledWith("Sexual image hold: the object key could not be resolved", { path: "lobby" })
    expect(logged()).not.toContain(USER)
  })

  it("the real audit writer stores the platform's row: no actor, no address, no organisation", async () => {
    audit.mockImplementation(jest.requireActual("@/lib/audit-log").auditInTx)
    await holdSexualImage(SEXUAL_HIDE, "profile", PROFILE_KEY, USER)
    expect(db.audit_logs.create).toHaveBeenCalledWith({
      data: {
        user_id: null,
        action: "moderation.sexual_image_hold",
        resource: "user",
        resource_id: USER,
        details: { objectKey: PROFILE_KEY, path: "profile", category: "sexual" },
        ip_address: null,
        org_id: null,
      },
    })
  })
})

describe("one page per user per 10 minutes", () => {
  it("a second pull from the same user writes its row and pages nobody", async () => {
    await holdSexualImage(SEXUAL_HIDE, "profile", PROFILE_KEY, USER)
    clock += PAGE_COOLDOWN_MS - 1
    await holdSexualImage(SEXUAL_HIDE, "blur", BLUR_KEY, USER)

    expect(audit).toHaveBeenCalledTimes(2)
    expect(page).toHaveBeenCalledTimes(1)
  })

  it("pages again once the 10 minutes are up, and for another user at once", async () => {
    await holdSexualImage(SEXUAL_HIDE, "profile", PROFILE_KEY, USER)
    await holdSexualImage(SEXUAL_HIDE, "lobby", LOBBY_KEY, "another-user")
    clock += PAGE_COOLDOWN_MS
    await holdSexualImage(SEXUAL_HIDE, "blur", BLUR_KEY, USER)

    expect(page).toHaveBeenCalledTimes(3)
  })

  it("two pulls at the same moment page once", async () => {
    await Promise.all([
      holdSexualImage(SEXUAL_HIDE, "profile", PROFILE_KEY, USER),
      holdSexualImage(SEXUAL_HIDE, "blur", BLUR_KEY, USER),
    ])
    expect(audit).toHaveBeenCalledTimes(2)
    expect(page).toHaveBeenCalledTimes(1)
  })

  it("no channel configured starts no cooldown: nobody was paged", async () => {
    page.mockResolvedValueOnce("unconfigured")
    await holdSexualImage(SEXUAL_HIDE, "profile", PROFILE_KEY, USER)
    await holdSexualImage(SEXUAL_HIDE, "blur", BLUR_KEY, USER)

    expect(page).toHaveBeenCalledTimes(2)
  })

  it("a pull whose audit row was not written pages even inside the window", async () => {
    await holdSexualImage(SEXUAL_HIDE, "profile", PROFILE_KEY, USER)
    audit.mockRejectedValueOnce(new Error("audit down"))
    await holdSexualImage(SEXUAL_HIDE, "blur", BLUR_KEY, USER)

    expect(page).toHaveBeenCalledTimes(2)
  })

  it("a send that throws gives the slot back, and a held-back page is logged by its path", async () => {
    page.mockRejectedValueOnce(new Error("channel exploded"))
    await holdSexualImage(SEXUAL_HIDE, "profile", PROFILE_KEY, USER)
    await holdSexualImage(SEXUAL_HIDE, "blur", BLUR_KEY, USER)
    await holdSexualImage(SEXUAL_HIDE, "lobby", LOBBY_KEY, USER)

    expect(page).toHaveBeenCalledTimes(2)
    expect(logger.info).toHaveBeenCalledWith("Sexual image page held back by the 10-minute cooldown", { path: "lobby" })
    expect(JSON.stringify((logger.info as jest.Mock).mock.calls)).not.toContain(LOBBY_KEY)
  })

  it.each(["failed", "unconfigured"])("a pull held back by a page still in flight is paged itself when that page comes back %s", async (result) => {
    let finish!: (r: string) => void
    page.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    const first = holdSexualImage(SEXUAL_HIDE, "profile", PROFILE_KEY, USER)
    while (page.mock.calls.length === 0) await new Promise((r) => setImmediate(r))
    const second = holdSexualImage(SEXUAL_HIDE, "blur", BLUR_KEY, USER)
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
    finish(result)
    await Promise.all([first, second])

    expect(page).toHaveBeenCalledTimes(2)
    expect(page.mock.calls[1][0]).toBe(message("blur"))
  })

  it("a pull held back by a page still in flight that then goes out is not paged again (control)", async () => {
    let finish!: (r: string) => void
    page.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    const first = holdSexualImage(SEXUAL_HIDE, "profile", PROFILE_KEY, USER)
    while (page.mock.calls.length === 0) await new Promise((r) => setImmediate(r))
    const second = holdSexualImage(SEXUAL_HIDE, "blur", BLUR_KEY, USER)
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
    finish("sent")
    await Promise.all([first, second])

    expect(page).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith("Sexual image page held back by the 10-minute cooldown", { path: "blur" })
  })

  it("a page that failed does not start the cooldown", async () => {
    page.mockResolvedValueOnce("failed")
    await holdSexualImage(SEXUAL_HIDE, "profile", PROFILE_KEY, USER)
    await holdSexualImage(SEXUAL_HIDE, "blur", BLUR_KEY, USER)

    expect(page).toHaveBeenCalledTimes(2)
  })
})

describe("the page is never lost to a pull that fails", () => {
  it("a profile pull that throws still pages, and the failure is logged", async () => {
    pulled.mockRejectedValueOnce(new Error("deadlock detected"))
    vendor.mockResolvedValue(SEXUAL_HIDE)

    await moderateProfilePhoto(PROFILE_URL, USER)

    expect(page).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      "Profile photo moderation failed; photo left in place",
      expect.objectContaining({ userId: USER, error: "deadlock detected" })
    )
  })

  it("a blur pull that throws still pages, and the failure is logged", async () => {
    pulled.mockRejectedValueOnce(new Error("deadlock detected"))
    vendor.mockResolvedValue(SEXUAL_HIDE)

    await moderateBlurPhoto(BLUR_URL, USER)

    expect(page).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      "Blurred photo moderation failed; left in place",
      expect.objectContaining({ userId: USER, key: BLUR_KEY, error: "deadlock detected" })
    )
    // Which photo, never the link to it (SCRUM-1512).
    expect(JSON.stringify((logger.error as jest.Mock).mock.calls)).not.toContain(BLUR_URL)
  })

  it("a Lobby photo another pass already decided pages nobody: that pass did", async () => {
    ;(db.board_posts.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    lobbyCheck.mockResolvedValue(SEXUAL_HIDE)

    await moderateLobbyPhoto(POST, lobbyCheck)

    expect(page).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })
})
