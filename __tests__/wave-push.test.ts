/*
 * A wave sends one push to the person waved at (SCRUM-1527, register D-060): "Someone at {event} waved at you", no
 * name, no pseudonym and no id of the sender anywhere; the room's id and the event's so the tap opens the room; at most
 * three an hour per recipient, the fourth wave stored as a wave but sending nothing; nothing for a recipient who
 * switched waves off. Who may be pushed (both inside now, not hidden, not a wave back) is the route's, pinned in
 * room-waves.test.ts; the rows and the wire payload on a db:migrate database are integration/wave-push.itest.ts.
 */
const mockDb = {
  events: { findUnique: jest.fn() },
  chat_groups: { findUnique: jest.fn() },
  profiles: { findUnique: jest.fn() },
  notifications: { count: jest.fn() },
}
jest.mock("@/lib/db", () => ({ db: mockDb }))

const mockSend = jest.fn()
jest.mock("@/lib/push-notifications", () => ({
  ...jest.requireActual("@/lib/push-notifications"),
  sendPushNotification: (...a: unknown[]) => mockSend(...a),
}))

const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
jest.mock("@/lib/logger", () => ({ logger: mockLog }))

import { notifyWave, WAVE_PUSHES_PER_HOUR } from "@/lib/wave-push"

const EVENT = "22222222-2222-2222-2222-222222222222"
const ROOM = "33333333-3333-3333-3333-333333333333"
const TO = "recipient-cuid"
const NOW = new Date("2026-11-29T14:00:00Z")

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers({ now: NOW, doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] })
  mockDb.events.findUnique.mockResolvedValue({ title: "Jalnapuri Nights" })
  mockDb.chat_groups.findUnique.mockResolvedValue({ id: ROOM })
  mockDb.profiles.findUnique.mockResolvedValue({ push_waves: true })
  mockDb.notifications.count.mockResolvedValue(0)
  mockSend.mockResolvedValue(true)
})

afterEach(() => jest.useRealTimers())

it("sends one push: the event as the title, the exact sentence as the body, the room and the event to open", async () => {
  await expect(notifyWave(EVENT, TO)).resolves.toBe(true)
  expect(mockSend).toHaveBeenCalledTimes(1)
  expect(mockSend).toHaveBeenCalledWith({
    userId: TO,
    title: "Jalnapuri Nights",
    body: "Someone at Jalnapuri Nights waved at you",
    data: { type: "wave", eventId: EVENT, chatGroupId: ROOM },
  })
  expect(mockDb.chat_groups.findUnique).toHaveBeenCalledWith({ where: { event_id: EVENT }, select: { id: true } })
})

it("carries nothing about the sender: no name, no pseudonym, no id, no photo", async () => {
  await notifyWave(EVENT, TO)
  const [{ title, body, data }] = mockSend.mock.calls[0]
  expect(Object.keys(data).sort()).toEqual(["chatGroupId", "eventId", "type"])
  expect(`${title} ${body}`).not.toMatch(/Cosmic|Panda|Arjun|http/)
})

it("clips a long event title at 60 characters, as the Lobby's pushes do, in the title and the body", async () => {
  const long = "Thiruvananthapuram Rooftop Sundowner and Open Mic Night, Edition Twelve"
  mockDb.events.findUnique.mockResolvedValue({ title: long })
  await notifyWave(EVENT, TO)
  const clipped = `${long.slice(0, 57)}...`
  expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ title: clipped, body: `Someone at ${clipped} waved at you` }))
})

it("sends nothing to somebody who switched waves off: no push and so no bell row", async () => {
  mockDb.profiles.findUnique.mockResolvedValue({ push_waves: false })
  await expect(notifyWave(EVENT, TO)).resolves.toBe(false)
  expect(mockSend).not.toHaveBeenCalled()
  // Control: on, the same wave pushes.
  mockDb.profiles.findUnique.mockResolvedValue({ push_waves: true })
  await expect(notifyWave(EVENT, TO)).resolves.toBe(true)
})

it("a person with no profile row hears waves (the column's default)", async () => {
  mockDb.profiles.findUnique.mockResolvedValue(null)
  await expect(notifyWave(EVENT, TO)).resolves.toBe(true)
})

describe("three an hour per recipient", () => {
  it("is three", () => {
    expect(WAVE_PUSHES_PER_HOUR).toBe(3)
  })

  it("counts the recipient's own wave rows in the last rolling hour", async () => {
    await notifyWave(EVENT, TO)
    expect(mockDb.notifications.count).toHaveBeenCalledWith({
      where: { user_id: TO, kind: "wave", created_at: { gt: new Date(NOW.getTime() - 60 * 60 * 1000) } },
    })
  })

  it("the fourth sends nothing and logs one line naming the event only", async () => {
    mockDb.notifications.count.mockResolvedValue(3)
    await expect(notifyWave(EVENT, TO)).resolves.toBe(false)
    expect(mockSend).not.toHaveBeenCalled()
    expect(mockLog.info).toHaveBeenCalledTimes(1)
    expect(mockLog.info).toHaveBeenCalledWith("Wave push capped", { eventId: EVENT })
    // Control: two in the hour, the third goes.
    mockDb.notifications.count.mockResolvedValue(2)
    await expect(notifyWave(EVENT, TO)).resolves.toBe(true)
  })
})

it("an event that is gone sends nothing", async () => {
  mockDb.events.findUnique.mockResolvedValue(null)
  await expect(notifyWave(EVENT, TO)).resolves.toBe(false)
  expect(mockSend).not.toHaveBeenCalled()
})

it("never throws: a failed read is logged and sends nothing, so the wave that caused it stands", async () => {
  mockDb.notifications.count.mockRejectedValue(new Error("pool exhausted"))
  await expect(notifyWave(EVENT, TO)).resolves.toBe(false)
  expect(mockSend).not.toHaveBeenCalled()
  expect(mockLog.error).toHaveBeenCalledWith("Wave push failed", { eventId: EVENT, error: "pool exhausted" })
})
