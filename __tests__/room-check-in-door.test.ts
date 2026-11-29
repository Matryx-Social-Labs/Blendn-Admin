const findEvent = jest.fn()
jest.mock("@/lib/db", () => ({ db: { events: { findUnique: (...a: unknown[]) => findEvent(...a) } } }))
jest.mock("@/lib/browse-scope", () => ({ mayOpenCity: async () => true }))

import { checkInDoorFor } from "@/lib/event-door"

/**
 * Who a room with no member row sends to its event (SCRUM-1560): a caller the
 * event page opens for, at an event's room that is open. Everything else is
 * answered without asking the gate, so a venue day, a Lobby post's, crew or
 * Blend room, a hidden event and a closed room cost no statement and say
 * nothing new.
 */
const NOW = Date.now()
const EVENT = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "event" as const,
  status: "published",
  deleted_at: null,
  end_time: new Date(NOW + 3_600_000),
}
const PUBLIC = { status: "published", visibility: "public", min_age: null, kind: "event", pre_suspension_status: null, organizer_id: "o", organizer_org_id: null, city: null }

beforeEach(() => findEvent.mockReset())

it("names the event to somebody the event page opens for", async () => {
  findEvent.mockResolvedValue(PUBLIC)
  await expect(checkInDoorFor("u", { kind: "event", event: EVENT })).resolves.toBe(EVENT.id)
})

it("names nothing to somebody the event page refuses", async () => {
  findEvent.mockResolvedValue({ ...PUBLIC, status: "draft" })
  await expect(checkInDoorFor("u", { kind: "event", event: EVENT })).resolves.toBeNull()
})

it.each([
  ["a venue day's room", { kind: "event" as const, event: { ...EVENT, kind: "venue_day" as const } }],
  ["a Lobby post's room", { kind: "board_post" as const, event: null }],
  ["a crew's room", { kind: "crew" as const, event: null }],
  ["a Blend's room", { kind: "blend" as const, event: null }],
  ["an event's room with no event loaded", { kind: "event" as const, event: null }],
  ["a deleted event's room", { kind: "event" as const, event: { ...EVENT, deleted_at: new Date(NOW) } }],
  ["a draft's room", { kind: "event" as const, event: { ...EVENT, status: "draft" } }],
  ["a room closed a day after its end", { kind: "event" as const, event: { ...EVENT, end_time: new Date(NOW - 2 * 86_400_000) } }],
])("answers %s without asking the gate", async (_label, room) => {
  await expect(checkInDoorFor("u", room)).resolves.toBeNull()
  expect(findEvent).not.toHaveBeenCalled()
})
