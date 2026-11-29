/**
 * The mobile upload routes serve the attendee app, which uploads `profile` and
 * `chat` media and deletes only profile photos (SCRUM-1250, SCRUM-1393). Event media is the dashboard's
 * (`/api/uploads/presigned-url`, behind a dashboard session); a non-attendee
 * never holds a mobile token (`lib/mobile-auth.ts`), so `folder: "events"` on
 * the mobile presign only ever reached a role check nobody could pass, and the
 * mobile delete let anybody who once uploaded event media remove it from a
 * live event after leaving the dashboard.
 */
import { NextRequest } from "next/server"

process.env.TIGRIS_ENDPOINT = "https://storage.test"
process.env.TIGRIS_ACCESS_KEY = "ak"
process.env.TIGRIS_SECRET_KEY = "sk"

const USER = "user-1"
const mockDeleteFile = jest.fn(async (key: string) => key)
const mockWithdraw = jest.fn(async (key: string) => key)
/** The photo's moderation row, as `photo_checks` holds it; null is no row yet. */
let mockCheck: { checked: boolean; hidden: boolean } | null = { checked: true, hidden: false }
const mockUpsert = jest.fn(async (args: unknown) => args)

jest.mock("@/lib/mobile-auth", () => ({ getAuthenticatedUser: async () => ({ userId: "user-1" }) }))
jest.mock("@/lib/rate-limit", () => ({ rateLimit: async () => null, userLimit: () => ({}) }))
jest.mock("@/lib/db", () => ({
  db: {
    photo_checks: {
      findUnique: async () => mockCheck,
      // The caller's pulled rows: the one photo, when it is pulled.
      findMany: async () => (mockCheck?.hidden ? [{ url: "https://blendn-media.fly.storage.tigris.dev/profile/user-1/1-a.jpg" }] : []),
      upsert: (args: unknown) => mockUpsert(args),
    },
  },
}))
jest.mock("@/lib/tigris", () => ({
  ...jest.requireActual("@/lib/tigris"),
  deleteFile: (key: string) => mockDeleteFile(key),
  withdrawFromPublic: (key: string) => mockWithdraw(key),
}))

import { POST as presign } from "@/app/api/mobile/uploads/presigned-url/route"
import { DELETE as remove } from "@/app/api/mobile/uploads/delete/route"

const request = (method: string, body: unknown) =>
  new NextRequest("http://localhost/x", { method, body: JSON.stringify(body) })

const photo = { filename: "a.jpg", contentType: "image/jpeg", size: 100 }
const host = "https://blendn-media.fly.storage.tigris.dev"

describe("mobile presigned-url", () => {
  it("signs a profile upload (control)", async () => {
    expect((await presign(request("POST", { ...photo, folder: "profile" }))).status).toBe(200)
  })

  it("refuses folder events with a 400: the app has no event uploads", async () => {
    expect((await presign(request("POST", { ...photo, folder: "events" }))).status).toBe(400)
  })
})

describe("mobile uploads/delete", () => {
  const own = `${host}/profile/${USER}/1-a.jpg`
  beforeEach(() => {
    mockDeleteFile.mockClear()
    mockWithdraw.mockClear()
    mockUpsert.mockClear()
    mockCheck = { checked: true, hidden: false }
  })

  it("deletes the caller's own profile photo once moderation has passed it (control)", async () => {
    const res = await remove(request("DELETE", { url: own }))
    expect(res.status).toBe(200)
    expect(mockDeleteFile).toHaveBeenCalledWith(`profile/${USER}/1-a.jpg`)
  })

  /*
   * SCRUM-1393. Moderation reaches a photo only at its public URL (the sweeper
   * HEADs the public bucket and the vendor fetches the URL), so one it has not
   * judged stays there for the verdict: deleting it, or withdrawing it to the
   * private bucket, loses what a hide would keep for 180 days.
   */
  it("keeps a photo moderation has not judged, for the verdict, and still answers deleted", async () => {
    mockCheck = { checked: false, hidden: false }
    const res = await remove(request("DELETE", { url: own }))
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ deleted: true })
    expect(mockDeleteFile).not.toHaveBeenCalled()
    expect(mockWithdraw).not.toHaveBeenCalled()
  })

  it("keeps a photo with no verdict recorded yet, and records it unchecked so the sweeper judges it", async () => {
    mockCheck = null
    const res = await remove(request("DELETE", { url: own }))
    expect(res.status).toBe(200)
    expect(mockDeleteFile).not.toHaveBeenCalled()
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { url: own }, create: { url: own, user_id: USER, checked: false } })
    )
  })

  it("answers 500 and deletes nothing when the unchecked row cannot be written, so the app can retry", async () => {
    mockCheck = null
    mockUpsert.mockRejectedValueOnce(new Error("db down"))
    const res = await remove(request("DELETE", { url: own }))
    expect(res.status).toBe(500)
    expect(mockDeleteFile).not.toHaveBeenCalled()
  })

  it("withdraws a pulled photo to the private bucket rather than deleting the copy the hold keeps", async () => {
    mockCheck = { checked: true, hidden: true }
    const res = await remove(request("DELETE", { url: own }))
    expect(res.status).toBe(200)
    expect(mockWithdraw).toHaveBeenCalledWith(`profile/${USER}/1-a.jpg`)
    expect(mockDeleteFile).not.toHaveBeenCalled()
  })

  it("refuses another person's profile photo with a 403 and deletes nothing", async () => {
    const res = await remove(request("DELETE", { url: `${host}/profile/user-2/1-a.jpg` }))
    expect(res.status).toBe(403)
    expect(mockDeleteFile).not.toHaveBeenCalled()
  })

  it("refuses the caller's own chat media with a 403: the app deletes only profile photos here", async () => {
    const res = await remove(request("DELETE", { url: `${host}/chat/${USER}/1-a.jpg` }))
    expect(res.status).toBe(403)
    expect(mockDeleteFile).not.toHaveBeenCalled()
  })

  it("refuses the caller's own event media with a 403 and deletes nothing", async () => {
    const res = await remove(request("DELETE", { url: `${host}/events/${USER}/1-a.jpg` }))
    expect(res.status).toBe(403)
    expect(mockDeleteFile).not.toHaveBeenCalled()
  })
})
