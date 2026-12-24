import { EventEmitter } from "events"
import { logger } from "@/lib/logger"
import { logSocketRefusals } from "@/lib/socket-refusals"

/*
 * SCRUM-1751: when a refused connection may write its next line. Only the clock is here; what the library reports, and
 * what the line says, is asked of a real server in `socket-origin-transports.test.ts`.
 */
it("writes again a minute after the last line of that kind, with every refusal since then in the count", () => {
  const warn = jest.spyOn(logger, "warn").mockImplementation(() => {})
  const counts = () => warn.mock.calls.map(([, meta]) => meta?.count)
  let now = 1_000_000
  const engine = new EventEmitter()
  logSocketRefusals(engine, () => now)
  const refuse = (times: number) => {
    for (let i = 0; i < times; i++) {
      engine.emit("connection_error", { req: { headers: {}, _query: { transport: "polling" } }, code: 1, message: "Session ID unknown", context: { sid: "nobody" } })
    }
  }

  refuse(1)
  now += 59_999
  refuse(48)
  expect(counts()).toEqual([1])

  now += 1
  refuse(1)
  expect(counts()).toEqual([1, 49])

  now += 59_999
  refuse(1)
  expect(counts()).toEqual([1, 49])

  now += 1
  refuse(1)
  expect(counts()).toEqual([1, 49, 2])
})
