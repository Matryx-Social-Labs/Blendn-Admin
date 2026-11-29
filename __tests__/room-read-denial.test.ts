jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
jest.mock("@/lib/db", () => ({ db: {} }))

import { roomReadDenial } from "@/lib/chat-window"
import { bannedRefusal } from "@/lib/moderation/actions"

/*
 * Who may read a room (SCRUM-205). One rule for the socket join and every
 * HTTP read; the integration test drives it through the three routes.
 */
// Ends tomorrow: open. The close is pinned below.
const published = { status: "published", deleted_at: null, kind: "event" as const, end_time: new Date(Date.now() + 86_400_000) }

it.each([
  ["active", null],
  ["muted", null], // a mute silences, it does not banish (SCRUM-178)
  ["left", null], // every member of an archived room; the transcript is theirs
  ["banned", "banned"],
] as const)("a %s member → %s", (status, expected) => {
  expect(roomReadDenial({ status, left_at: null, last_allowed_at: null, admitted: true }, published)).toBe(expected)
})

it("refuses somebody who left the room themselves, as a non-member", () => {
  // `left_at` is written only by POST /chat/groups/:id/leave. The socket join,
  // the history, the roster and polls all read this one rule.
  expect(roomReadDenial({ status: "left", left_at: new Date(), last_allowed_at: null, admitted: true }, published)).toBe("not_member")
})

it("refuses somebody with no membership row", () => {
  expect(roomReadDenial(null, published)).toBe("not_member")
  expect(roomReadDenial(undefined, published)).toBe("not_member")
})

it("hides a draft event's room even from an active member", () => {
  expect(roomReadDenial({ status: "active", left_at: null, last_allowed_at: null, admitted: true }, { ...published, status: "draft" })).toBe("hidden")
})

it("hides a deleted event's room even from an active member (SCRUM-303)", () => {
  expect(roomReadDenial({ status: "active", left_at: null, last_allowed_at: null, admitted: true }, { ...published, deleted_at: new Date() })).toBe("hidden")
})

describe("a closed room is gone (SCRUM-1026)", () => {
  const ENDS = new Date("2026-08-16T22:00:00Z")
  const ended = { status: "published", deleted_at: null, kind: "event" as const, end_time: ENDS }
  const member = { status: "left", left_at: null, last_allowed_at: null, admitted: true }
  const hoursAfter = (h: number) => new Date(ENDS.getTime() + h * 3_600_000)

  it("is read by its members until a day after the end", () => {
    expect(roomReadDenial(member, ended, hoursAfter(23.9))).toBeNull()
  })

  it("is hidden from everyone, members included, from a day after the end", () => {
    expect(roomReadDenial(member, ended, hoursAfter(24))).toBe("hidden")
    expect(roomReadDenial({ ...member, status: "active" }, ended, hoursAfter(24 * 30))).toBe("hidden")
  })

  it("leaves a venue day to its own clock (the reset, answered as not_live)", () => {
    const day = { ...ended, kind: "venue_day" as const }
    expect(roomReadDenial({ status: "active", left_at: null, last_allowed_at: hoursAfter(-1), admitted: true }, day, hoursAfter(25))).toBe("not_live")
  })
})

it("says who removed them", () => {
  expect(bannedRefusal({ banned_by: "user_organiser" })).toBe("The host has removed you from this room.")
})

it("tells a restored account the way back in, not a verdict nobody made (SCRUM-291)", () => {
  // A ban with nobody behind it is a suspension's, and a suspended account never
  // gets this far — so whoever reads it has been restored, and checking in lifts it.
  const sentence = bannedRefusal({ banned_by: null })
  expect(sentence).toMatch(/restored/i)
  expect(sentence).toMatch(/check in at the event/i)
  expect(sentence).not.toMatch(/policy violations/)
})
