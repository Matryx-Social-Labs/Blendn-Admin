import { readFileSync } from "fs"
import { join } from "path"
import {
  CHECK_IN_REQUIRED,
  CHECK_IN_REQUIRED_MESSAGE,
  chatClosedMessage,
  checkInCount,
  eventRoomAdmits,
  mayWriteToRoom,
  roomReadDenial,
} from "@/lib/chat-window"
import * as chatWindow from "@/lib/chat-window"

/**
 * An event's room needs a check-in at that event (D-064, SCRUM-1545).
 *
 * At the pilot a guest who had tapped Going read and wrote the room three
 * hours before reaching the venue: the room admitted an RSVP or a saved event
 * from doors to a day after the end, and a member row, once written, was
 * never asked again. The room is now for the people who were there, plus the
 * people running the night (`canOperate`), and a member row alone is not
 * enough.
 */
const read = (...p: string[]) => readFileSync(join(__dirname, "..", ...p), "utf8")

const NOW = new Date("2026-11-28T09:00:00Z")
const EVENT = {
  status: "published" as const,
  deleted_at: null,
  kind: "event" as const,
  start_time: new Date("2026-11-28T08:30:00Z"),
  end_time: new Date("2026-11-28T14:00:00Z"),
}
const VENUE_DAY = { ...EVENT, kind: "venue_day" as const }
const ROOM = { status: "active" as const }
const ROW = { status: "active", left_at: null, last_allowed_at: null }

describe("the rule", () => {
  it("admits a check-in or somebody running the night, and nobody else", () => {
    expect(eventRoomAdmits(EVENT, { checkedIn: true, operates: false })).toBe(true)
    expect(eventRoomAdmits(EVENT, { checkedIn: false, operates: true })).toBe(true)
    expect(eventRoomAdmits(EVENT, { checkedIn: false, operates: false })).toBe(false)
  })

  it("leaves a venue day to its own door (Go Live)", () => {
    expect(eventRoomAdmits(VENUE_DAY, { checkedIn: false, operates: false })).toBe(true)
  })

  it("counts any check-in that happened: open, checked out, or with its point forgotten", () => {
    // `check_in_time` is set by the one check-in writer and kept by check-out and the day-3 forget sweep.
    expect(checkInCount("u1")).toEqual({
      _count: { select: { check_ins: { where: { user_id: "u1", check_in_time: { not: null } } } } },
    })
  })

  it("has no RSVP or saved tier left to admit anybody", () => {
    expect("roomEntitlement" in chatWindow).toBe(false)
    expect("entitlementAdmits" in chatWindow).toBe(false)
    expect(read("lib", "chat-window.ts")).not.toMatch(/rsvpGoing|interested:/)
  })
})

describe("a member row is never enough", () => {
  it("refuses an un-admitted row on read", () => {
    expect(roomReadDenial({ ...ROW, admitted: false }, EVENT, NOW)).toBe("check_in_required")
    expect(roomReadDenial({ ...ROW, admitted: true }, EVENT, NOW)).toBeNull()
  })

  it("refuses an un-admitted row on write", () => {
    expect(mayWriteToRoom({ ...ROW, admitted: false }, EVENT, ROOM, NOW)).toEqual({ reason: "check_in_required" })
    expect(mayWriteToRoom({ ...ROW, admitted: true }, EVENT, ROOM, NOW)).toBeNull()
  })

  it("still names a ban first: the true reason for somebody removed", () => {
    expect(roomReadDenial({ ...ROW, status: "banned", admitted: false }, EVENT, NOW)).toBe("banned")
    expect(mayWriteToRoom({ ...ROW, status: "banned", admitted: false }, EVENT, ROOM, NOW)).toEqual({ reason: "banned" })
  })

  it("still closes the room for everybody a day after the end", () => {
    const later = new Date(EVENT.end_time.getTime() + 25 * 3_600_000)
    expect(roomReadDenial({ ...ROW, admitted: true }, EVENT, later)).toBe("hidden")
  })

  it("does not ask a venue day's member for a check-in", () => {
    const live = { ...ROW, last_allowed_at: new Date(NOW.getTime() + 3_600_000), admitted: false }
    expect(roomReadDenial(live, VENUE_DAY, NOW)).toBeNull()
    expect(mayWriteToRoom(live, VENUE_DAY, ROOM, NOW)).toBeNull()
  })
})

describe("the refusal", () => {
  it("says the remedy in words a person can act on", () => {
    expect(CHECK_IN_REQUIRED).toBe("CHECK_IN_REQUIRED")
    expect(CHECK_IN_REQUIRED_MESSAGE).toBe("Check in at the venue to open the room.")
    expect(chatClosedMessage("check_in_required")).toBe(CHECK_IN_REQUIRED_MESSAGE)
  })

  it("stops telling people an RSVP opens the room", () => {
    for (const file of [
      ["lib", "chat-window.ts"],
      ["app", "api", "mobile", "events", "[eventId]", "chat", "route.ts"],
    ]) {
      expect(read(...file)).not.toContain("RSVP to this event to join the chat")
    }
  })
})
