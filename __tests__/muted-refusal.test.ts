const mockFindUser = jest.fn()
jest.mock("@/lib/db", () => ({ db: { user: { findUnique: (...a: unknown[]) => mockFindUser(...a) } } }))
jest.mock("@/lib/socket-server", () => ({ emitChatMessageHidden: jest.fn(), emitChatMemberMuted: jest.fn() }))
const mockLogError = jest.fn()
jest.mock("@/lib/logger", () => ({ logger: { error: (...a: unknown[]) => mockLogError(...a), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }))

import { mutedByOf, mutedRefusal } from "@/lib/moderation/actions"
import { mutedRefusalResponse } from "@/lib/muted-refusal-response"
import { readFileSync } from "fs"
import { join } from "path"

/**
 * A mute says who muted you, in one of three words and never an id.
 *
 * `muted_by` null is the room's filter; a host's mute and a member of staff's
 * are both a person's id, and only the muter's role tells them apart. The
 * sentence and the `mutedBy` word come from the same rule, so the composer and
 * the "Just now" line cannot blame different people.
 */
const read = (rel: string) =>
  readFileSync(join(__dirname, "..", rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")

beforeEach(() => mockFindUser.mockReset())

describe("mutedByOf", () => {
  it("is auto when nobody muted, without a lookup", async () => {
    expect(await mutedByOf(null)).toBe("auto")
    expect(mockFindUser).not.toHaveBeenCalled()
  })

  it("is host for anybody but staff, whatever their account role", async () => {
    for (const role of ["organizer", "venue_owner", "attendee", "sponsor"]) {
      mockFindUser.mockResolvedValueOnce({ role })
      expect(await mutedByOf("muter-1")).toBe("host")
    }
  })

  it("is staff when the muter is an app admin, looked up by the muter's id and role alone", async () => {
    mockFindUser.mockResolvedValueOnce({ role: "app_admin" })
    expect(await mutedByOf("muter-2")).toBe("staff")
    expect(mockFindUser).toHaveBeenCalledWith({ where: { id: "muter-2" }, select: { role: true } })
  })

  it("names nobody when the muter's account is gone", async () => {
    mockFindUser.mockResolvedValueOnce(null)
    expect(await mutedByOf("gone")).toBeUndefined()
  })

  it("names nobody, and logs, when the lookup fails: the refusal still goes out", async () => {
    mockFindUser.mockRejectedValueOnce(new Error("connection reset"))
    expect(await mutedByOf("muter-3")).toBeUndefined()
    expect(mockLogError).toHaveBeenCalledWith(expect.stringContaining("Muter lookup failed"), expect.objectContaining({ mutedById: "muter-3" }))

    mockFindUser.mockRejectedValueOnce(new Error("connection reset"))
    const res = await mutedRefusalResponse({ muted_by: "muter-3" })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ success: false, error: "You are muted in this room.", errorCode: "USER_MUTED" })
  })
})

describe("mutedRefusal", () => {
  it("names the host when a host applied the mute", () => {
    expect(mutedRefusal("host")).toBe("The host has muted you in this room.")
  })

  it("names the filter when nobody did", () => {
    expect(mutedRefusal("auto")).toContain("flagged for policy violations")
  })

  it("blames no host for a staff mute or an unknown muter", () => {
    for (const by of ["staff", undefined] as const) {
      expect(mutedRefusal(by)).toBe("You are muted in this room.")
    }
  })
})

describe("mutedRefusalResponse", () => {
  it("is a 403 USER_MUTED carrying the sentence, the reason and the word", async () => {
    mockFindUser.mockResolvedValueOnce({ role: "app_admin" })
    const res = await mutedRefusalResponse({ muted_by: "staff-1" }, "muted")
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      success: false,
      error: "You are muted in this room.",
      errorCode: "USER_MUTED",
      reasonCode: "muted",
      mutedBy: "staff",
    })
  })

  it("leaves mutedBy out when nobody can be named", async () => {
    mockFindUser.mockResolvedValueOnce(null)
    const body = await (await mutedRefusalResponse({ muted_by: "gone" })).json()
    expect(body).not.toHaveProperty("mutedBy")
    expect(body).not.toHaveProperty("reasonCode")
  })
})

describe("every mute refusal goes through one helper", () => {
  it("the send and reaction routes refuse a mute only with mutedRefusalResponse", () => {
    for (const f of [
      "app/api/mobile/chat/groups/[chatGroupId]/messages/route.ts",
      "app/api/mobile/chat/groups/[chatGroupId]/messages/[messageId]/reactions/route.ts",
      "app/api/mobile/events/[eventId]/chat/route.ts",
    ]) {
      const src = read(f)
      expect(src).toContain("mutedRefusalResponse(")
      expect(src).not.toContain("ErrorCode.USER_MUTED")
      expect(src).not.toContain("flagged for policy violations")
    }
  })

  it("leaves an audit row for every member action from the dashboard", () => {
    const src = read("app/api/events/[id]/chat/members/[userId]/route.ts")
    expect(src).toMatch(/auditLog\(\{[\s\S]*action: `chat\.member_\$\{action\}`/)
  })
})
