import { logger } from "../logger"
import type { ModerationCheck } from "./openai-moderation"

/**
 * How a room send's inline text check ended, measured (SCRUM-1525, register D-062).
 *
 * Both send routes race the OpenAI check against a 1 s timer before anything
 * is emitted. At the pilot every line took ~1,020 ms and nothing said why: the
 * check's time and ending were logged nowhere. This writes one line per send
 * that reached the race, the same on both routes so one grep finds them all:
 *
 *   logger.info("Room send moderation race", { inlineMs, outcome, route })
 *
 * `inlineMs` runs from the check's start (beside the write) to the race's end.
 * A race the timer won adds `lateMs` (race end to the check's own answer) and
 * `lateOutcome`: a big room awaits that answer (`verdictForBigRoom`), and in any
 * other room the line is written when the check settles, after the response. Nothing else: no user,
 * message, room or event id, no content, no categories (SCRUM-1512).
 *
 * Measurement only. It never throws into the route and never changes what the
 * send does; a send refused or hidden before the race logs nothing.
 */
const ROOM_SEND_RACE_LOG = "Room send moderation race"

type RaceOutcome = "verdict" | "timeout" | "error" | "no_key"

/** `checked` is a verdict whatever it says; otherwise the check's own reason. */
const outcomeOf = (check: ModerationCheck): RaceOutcome => (check.checked ? "verdict" : check.reason)

export function raceTiming(route: "group" | "event") {
  const startedAt = performance.now()
  let raceEndedAt = 0
  let line: Record<string, unknown> | undefined
  let logged = false
  const late = (check: ModerationCheck) => {
    // Called inside verdictForBigRoom's try, whose catch refuses the send: this must never throw either.
    try {
      if (line) line = { ...line, lateMs: Math.round(performance.now() - raceEndedAt), lateOutcome: outcomeOf(check) }
    } catch {
      // The late fields are lost; the send is not refused for it.
    }
  }
  const write = () => {
    try {
      logger.info(ROOM_SEND_RACE_LOG, line)
    } catch {
      // A measurement that cannot be written is lost; the send it measured is not.
    }
  }
  return {
    /** The race settled with `check`, or threw (no argument). The first call counts. */
    raced(check?: ModerationCheck) {
      if (line) return
      raceEndedAt = performance.now()
      line = { inlineMs: Math.round(raceEndedAt - startedAt), outcome: check ? outcomeOf(check) : "error", route }
    },
    /** The late verdict: a big room's awaited one, or (via `log`) a small room's after the send. */
    late,
    /**
     * Once, and never into the caller. A race the timer won with no late verdict yet (a room that is
     * not big) is written when `pending` settles, with `lateMs`/`lateOutcome`: off the send, which
     * neither awaits it nor waits for it. Everything else is written now.
     */
    log(pending?: Promise<ModerationCheck>) {
      if (!line || logged) return
      logged = true
      if (pending && line.outcome === "timeout" && !("lateMs" in line)) {
        void pending.then(late, () => late({ checked: false, reason: "error" })).then(write)
        return
      }
      write()
    },
  }
}
