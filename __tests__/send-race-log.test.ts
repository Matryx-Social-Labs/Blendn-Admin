/*
 * The room send's race log (lib/moderation/send-race-log.ts, SCRUM-1525): one
 * line per send, the first ending counts, and late fields only after a race.
 * The routes' own behaviour is in integration/room-send-race-log.itest.ts.
 */
import { logger } from "@/lib/logger"
import { raceTiming } from "@/lib/moderation/send-race-log"

const LINE = "Room send moderation race"
let now = 0
beforeEach(() => {
  now = 0
  jest.spyOn(performance, "now").mockImplementation(() => now)
})
afterEach(() => jest.restoreAllMocks())

it("writes one line, with the first ending, however often the route asks", () => {
  const info = jest.spyOn(logger, "info").mockImplementation(() => undefined)
  const timing = raceTiming("group")
  now = 420
  timing.raced({ checked: true, result: null })
  now = 900
  timing.raced()
  timing.log()
  timing.log()
  expect(info.mock.calls).toEqual([[LINE, { inlineMs: 420, outcome: "verdict", route: "group" }]])
})

it("adds late fields only to a race that ended, timed from its end", () => {
  const info = jest.spyOn(logger, "info").mockImplementation(() => undefined)
  const timing = raceTiming("event")
  timing.late({ checked: true, result: null })
  timing.log()
  expect(info).not.toHaveBeenCalled()
  now = 1000
  timing.raced({ checked: false, reason: "timeout" })
  now = 1600
  timing.late({ checked: false, reason: "error" })
  timing.log()
  expect(info.mock.calls).toEqual([[LINE, { inlineMs: 1000, outcome: "timeout", route: "event", lateMs: 600, lateOutcome: "error" }]])
})

it("defers a lost race's line until the pending check settles, and writes it once", async () => {
  const info = jest.spyOn(logger, "info").mockImplementation(() => undefined)
  const timing = raceTiming("group")
  let settle: (c: { checked: true; result: null }) => void = () => undefined
  const pending = new Promise<{ checked: true; result: null }>((r) => (settle = r))
  now = 1000
  timing.raced({ checked: false, reason: "timeout" })
  timing.log(pending)
  timing.log(pending)
  timing.log()
  expect(info).not.toHaveBeenCalled()
  now = 1700
  settle({ checked: true, result: null })
  await pending
  await new Promise((r) => setImmediate(r))
  expect(info.mock.calls).toEqual([[LINE, { inlineMs: 1000, outcome: "timeout", route: "group", lateMs: 700, lateOutcome: "verdict" }]])
})

it("writes a won race, an error and no_key at once, whatever it is handed", () => {
  const info = jest.spyOn(logger, "info").mockImplementation(() => undefined)
  const never = new Promise<never>(() => undefined)
  for (const check of [{ checked: true, result: null }, { checked: false, reason: "error" }, { checked: false, reason: "no_key" }] as const) {
    const timing = raceTiming("event")
    timing.raced(check)
    timing.log(never)
  }
  expect(info.mock.calls.map((c) => (c[1] as { outcome: string }).outcome)).toEqual(["verdict", "error", "no_key"])
})

it("writes a big room's line at once: its late verdict is already there", () => {
  const info = jest.spyOn(logger, "info").mockImplementation(() => undefined)
  const timing = raceTiming("event")
  now = 1000
  timing.raced({ checked: false, reason: "timeout" })
  now = 1400
  timing.late({ checked: true, result: null })
  timing.log(new Promise<never>(() => undefined))
  expect(info.mock.calls).toEqual([[LINE, { inlineMs: 1000, outcome: "timeout", route: "event", lateMs: 400, lateOutcome: "verdict" }]])
})

it("says the vendor's own 8 s abort as lateOutcome `timeout` after a lost race", async () => {
  const info = jest.spyOn(logger, "info").mockImplementation(() => undefined)
  const timing = raceTiming("group")
  now = 1000
  timing.raced({ checked: false, reason: "timeout" })
  now = 8000
  const pending = Promise.resolve({ checked: false as const, reason: "timeout" as const })
  timing.log(pending)
  await pending
  await new Promise((r) => setImmediate(r))
  expect(info.mock.calls).toEqual([[LINE, { inlineMs: 1000, outcome: "timeout", route: "group", lateMs: 7000, lateOutcome: "timeout" }]])
})

it("leaves no unhandled rejection off the send, whatever the logger, the clock or the check does", async () => {
  const unhandled = jest.fn()
  process.on("unhandledRejection", unhandled)
  try {
    jest.spyOn(logger, "info").mockImplementation(() => {
      throw new Error("log transport down")
    })
    const settled = raceTiming("group")
    const rejected = raceTiming("event")
    settled.raced({ checked: false, reason: "timeout" })
    rejected.raced({ checked: false, reason: "timeout" })
    jest.spyOn(performance, "now").mockImplementation(() => {
      throw new Error("clock gone")
    })
    settled.log(Promise.resolve({ checked: true, result: null }))
    rejected.log(Promise.reject(new Error("vendor exploded late")))
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    expect(unhandled).not.toHaveBeenCalled()
  } finally {
    process.off("unhandledRejection", unhandled)
  }
})

it("never throws, whatever the logger or the clock does", () => {
  jest.spyOn(logger, "info").mockImplementation(() => {
    throw new Error("log transport down")
  })
  const timing = raceTiming("group")
  timing.raced({ checked: true, result: null })
  jest.spyOn(performance, "now").mockImplementation(() => {
    throw new Error("clock gone")
  })
  expect(() => timing.late({ checked: true, result: null })).not.toThrow()
  expect(() => timing.log()).not.toThrow()
})
