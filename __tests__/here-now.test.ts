import { CONFIRMED_WINDOW_MINUTES, isHereNow, seenSince } from "@/lib/presence"
import { hereNowWhere, inRoomWhere } from "@/lib/event-kind"

/**
 * D-065 (SCRUM-1573): "here now" is an open check-in with a ping in the last
 * `CONFIRMED_WINDOW_MINUTES`, or at a venue day an open Go Live window. The
 * database's half is `__tests__/integration/silent-guests-not-here.itest.ts`.
 */
const NOW = new Date("2026-11-30T12:00:00Z")
const ago = (m: number) => new Date(NOW.getTime() - m * 60_000)
const row = (o: Partial<{ status: string; last_seen_at: Date | null; expires_at: Date | null }>) => ({
  status: "checked_in",
  last_seen_at: ago(1),
  expires_at: null,
  ...o,
})

describe("seenSince", () => {
  it("is the start of the 30-minute window", () => {
    expect(CONFIRMED_WINDOW_MINUTES).toBe(30)
    expect(seenSince(NOW)).toEqual(ago(30))
  })
})

describe("isHereNow", () => {
  it("a ping 29 minutes ago is here; 31 is here earlier; exactly 30 is out (strict)", () => {
    expect(isHereNow(row({ last_seen_at: ago(29) }), NOW)).toBe(true)
    expect(isHereNow(row({ last_seen_at: ago(31) }), NOW)).toBe(false)
    expect(isHereNow(row({ last_seen_at: ago(30) }), NOW)).toBe(false)
  })

  it("never seen is not here", () => {
    expect(isHereNow(row({ last_seen_at: null }), NOW)).toBe(false)
  })

  it("a checked-out row is not here, however fresh its ping", () => {
    expect(isHereNow(row({ status: "checked_out", last_seen_at: ago(1) }), NOW)).toBe(false)
  })

  it("a Go Live window still open is here with a two-hour-old ping (venue days unchanged)", () => {
    expect(isHereNow(row({ expires_at: new Date(NOW.getTime() + 60_000), last_seen_at: ago(120) }), NOW)).toBe(true)
  })

  it("a Go Live window that has ended is not here, however fresh the ping", () => {
    expect(isHereNow(row({ expires_at: ago(1), last_seen_at: ago(0) }), NOW)).toBe(false)
  })
})

describe("hereNowWhere", () => {
  it("is open, and either a real event seen within the window or a venue day whose window is open", () => {
    expect(hereNowWhere(NOW)).toEqual({
      AND: [
        {
          status: "checked_in",
          OR: [
            { event: { kind: "event" }, last_seen_at: { gt: ago(30) } },
            { event: { kind: "venue_day" }, expires_at: { gt: NOW } },
          ],
        },
      ],
    })
  })

  it("replaces inRoomWhere and never sits beside it: both own `AND`, so the second spread wins", () => {
    // Spread after inRoomWhere: the ping filter is kept and inRoomWhere's is gone.
    expect({ ...inRoomWhere(undefined, NOW), ...hereNowWhere(NOW) }).toEqual(hereNowWhere(NOW))
    // Spread before it: the ping filter is silently lost. This is the usage rule's reason.
    const lost = { ...hereNowWhere(NOW), ...inRoomWhere(undefined, NOW) }
    expect(JSON.stringify(lost)).not.toContain("last_seen_at")
  })
})
