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
