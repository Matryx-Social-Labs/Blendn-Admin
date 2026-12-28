import type { PrismaClient } from "@prisma/client"
import { Client } from "pg"

import { db } from "@/lib/db"

/**
 * What was started on one transaction, while `run` ran, before the last thing started there had its answer. Two watches:
 *
 * - `pg: …`, a query on a connection still running another: pg 8 queues it and warns, pg 9 refuses it.
 * - `client: …`, an operation on a transaction of the app's client (`lib/db`) still waiting for another. Prisma puts most
 *   of these in order itself, so pg never sees them; this one says so all the same.
 *
 * Not a suite: `jest.integration.config.ts` runs `*.itest.ts`.
 */
export async function startedWhileBusy(run: () => Promise<unknown>): Promise<string[]> {
  const early: string[] = []
  await db.$connect() // builds the app's client, which `lib/db` re-reads from `globalThis` on every access
  const app = globalThis.prisma!

  const query = Client.prototype.query as (...args: unknown[]) => unknown
  const spy = jest.spyOn(Client.prototype, "query").mockImplementation(function (this: { _activeQuery: unknown; _queryQueue: unknown[] }, ...args: unknown[]) {
    if (this._activeQuery || this._queryQueue.length > 0) early.push(`pg: ${(args[0] as { text?: string }).text ?? String(args[0])}`)
    return query.apply(this, args)
  } as never)

  const waiting = new Map<string, number>()
  globalThis.prisma = app.$extends({
    query: {
      async $allOperations({ model, operation, args, query: send, __internalParams }: Operation) {
        const tx = __internalParams?.transaction
        if (tx?.kind !== "itx") return send(args)
        const before = waiting.get(tx.id) ?? 0
        if (before > 0) early.push(`client: ${model ?? ""}.${operation}`)
        waiting.set(tx.id, before + 1)
        try {
          return await send(args)
        } finally {
          waiting.set(tx.id, waiting.get(tx.id)! - 1)
        }
      },
    },
  }) as unknown as PrismaClient

  try {
    await run()
  } finally {
    globalThis.prisma = app
    spy.mockRestore()
  }
  return early
}

/** `__internalParams` is Prisma's own and untyped: which transaction an operation runs on is nowhere else. */
interface Operation {
  model?: string
  operation: string
  args: unknown
  query: (args: unknown) => Promise<unknown>
  __internalParams?: { transaction?: { kind: string; id: string } }
}
