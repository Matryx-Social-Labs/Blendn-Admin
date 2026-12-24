import type { EventEmitter } from "events"
import type { IncomingMessage } from "http"
import { logger } from "./logger"

/** Anybody can cause a refusal without signing in, so each kind writes at most one line in this time. */
const LINE_EVERY_MS = 60_000

/** What engine.io passes to `connection_error`. `message` and `context.name` are its own fixed words. */
interface Refusal {
  req: IncomingMessage & { _query?: Record<string, string> }
  code: number
  message: string
  context?: { name?: string }
}

/**
 * One line in the log for a connection the socket server's engine refuses. It repeats nothing the caller wrote: no
 * header, address, query or session id.
 *
 * The engine answers only after this has run, so it reads fixed fields and cannot throw: a throw would cost the caller
 * the 400.
 */
export function logSocketRefusals(engine: EventEmitter, now: () => number = Date.now): void {
  // By kind, which is made of fixed words only, so traffic cannot grow it.
  const kinds = new Map<string, { writtenAt: number; since: number }>()

  engine.on("connection_error", ({ req, code, message, context }: Refusal) => {
    const reason = context?.name ?? message
    const asked = req._query?.transport
    const transport = asked === "websocket" || asked === "polling" ? asked : "other"
    const kind = `${reason} ${transport}`
    const last = kinds.get(kind)
    const count = (last?.since ?? 0) + 1

    // shortcut: the count is per process, a shared store when there is a second replica.
    if (last && now() - last.writtenAt < LINE_EVERY_MS) {
      kinds.set(kind, { ...last, since: count })
      return
    }
    kinds.set(kind, { writtenAt: now(), since: 0 })
    // Anybody can cause a refusal, so it is not an error.
    logger.warn("Socket connection refused", { code, reason, transport, origin: req.headers.origin !== undefined, count })
  })
}
