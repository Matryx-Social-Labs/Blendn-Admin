/**
 * API M6 follow-up (SCRUM-945, SCRUM-1242): every presign requires `size`, and
 * the size is signed into the URL. The mobile route once let a request with no
 * `size`, or an X-App-Version before 1.0.1, have an unbound URL; every shipped
 * build sends it, so no version is exempt.
 */
import { NextRequest } from "next/server"

process.env.TIGRIS_ENDPOINT = "https://storage.test"
process.env.TIGRIS_ACCESS_KEY = "ak"
process.env.TIGRIS_SECRET_KEY = "sk"

jest.mock("@/lib/mobile-auth", () => ({ getAuthenticatedUser: async () => ({ userId: "user-1" }) }))
jest.mock("@/lib/auth", () => ({ getAuth: async () => ({ user: { id: "staff-1", role: "organizer" } }) }))
jest.mock("@/lib/rate-limit", () => ({ rateLimit: async () => null, userLimit: () => ({}) }))
jest.mock("@/lib/db", () => ({ db: {} }))

import { POST as mobile } from "@/app/api/mobile/uploads/presigned-url/route"
import { POST as staff } from "@/app/api/uploads/presigned-url/route"

const ask = (h: typeof mobile, body: unknown, version?: string) =>
  h(
    new NextRequest("http://localhost/x", {
      method: "POST",
      headers: version ? { "x-app-version": version } : {},
      body: JSON.stringify(body),
    })
  )
const call = (h: typeof mobile, body: unknown, version?: string) => ask(h, body, version).then((r) => r.status)

const photo = { filename: "a.jpg", contentType: "image/jpeg", folder: "profile" }

describe("mobile presigned-url", () => {
  it.each([undefined, "1.0.0", "0.9.0", "1.0.1", "garbage"])("refuses a request with no size, X-App-Version %s", async (version) => {
    expect(await call(mobile, photo, version)).toBe(400)
  })
  it("signs the declared size into the URL, whatever the version", async () => {
    for (const version of [undefined, "1.0.0"]) {
      const res = await ask(mobile, { ...photo, size: 100 }, version)
      expect(res.status).toBe(200)
      const { data } = (await res.json()) as { data: { uploadUrl: string } }
      expect(new URL(data.uploadUrl).searchParams.get("X-Amz-SignedHeaders")).toContain("content-length")
    }
  })
})

describe("staff presigned-url", () => {
  const evt = { filename: "a.jpg", contentType: "image/jpeg", folder: "events" }
  it("always requires size", async () => {
    expect(await call(staff, evt)).toBe(400)
    expect(await call(staff, { ...evt, size: 100 })).toBe(200)
  })
  it("refuses a size above the folder ceiling", async () => {
    expect(await call(staff, { ...evt, size: 21 * 1024 * 1024 })).toBe(400)
  })
})
