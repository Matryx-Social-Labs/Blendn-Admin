import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { recentlyBlocked } from "@/lib/account-blocklist"
import { db as appDb } from "@/lib/db"

/**
 * The product-event buffer's flush (lib/product-events.ts): a timer's write, 10 s after the last, that no request
 * waits for. Counted, it landed inside a measured request now and then as one more statement and one more wave, more
 * often on a loaded runner (roster-scope "few waves", 5 for 4, with four jest workers).
 */
const TELEMETRY_FLUSH = /^INSERT INTO "public"\."product_events"/

/**
 * Counts the SQL statements a request really issues, not the Prisma
 * operations (`query-budget.itest.ts` counts those): Prisma 7 runs every
 * `include` level as its own statement, even under a parent that is null, so
 * one `findUnique` can be thirty-odd round trips. Assigned to
 * `globalThis.prisma`, which `lib/db.ts` re-reads on every access.
 */
export function sqlCounter() {
  const previous = globalThis.prisma
  const statements: string[] = []
  const spans: { start: number; end: number }[] = []
  const client = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
    log: [{ emit: "event", level: "query" }],
  })
  client.$on("query", (e) => {
    // Transaction control is not a round trip worth counting against the route, nor the telemetry flush.
    if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(e.query) || TELEMETRY_FLUSH.test(e.query)) return
    statements.push(e.query)
    const end = e.timestamp.getTime()
    spans.push({ start: end - Number(e.duration), end })
  })
  globalThis.prisma = client
  return {
    statements,
    reset: () => void (statements.length = 0),
    /** Run `fn` with a clean counter; the statements it issued. */
    async during<T>(fn: () => Promise<T>): Promise<{ result: T; sql: string[]; levels: number }> {
      statements.length = 0
      spans.length = 0
      const result = await fn()
      // A recorder that has stopped recording reads as a route that costs nothing.
      expect(statements.length).toBeGreaterThan(0)
      return { result, sql: [...statements], levels: levelsOf(spans) }
    },
    async stop() {
      globalThis.prisma = previous
      await client.$disconnect()
    },
  }
}

/**
 * How many times the request waited on the database in series: statements that
 * overlapped in time are one level. A measure, to read beside the statement
 * count; at millisecond resolution it can merge two quick levels, never invent one.
 */
export function levelsOf(spans: { start: number; end: number }[]): number {
  let levels = 0
  let reach = -Infinity
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    if (span.start >= reach) levels += 1
    reach = Math.max(reach, span.end)
  }
  return levels
}

/**
 * The longest chain of operations each started after the one before it ended: how many times the request waited on
 * the database in series. Counted as levels (`levelsOf`), a read that waited on a quick one could start before a slower
 * sibling of that quick one had ended and be merged into its wave: roster-scope read 4 where its chain is 5, by 3 ms,
 * and 5 on a loaded runner (SCRUM-1588).
 */
export function chainOf(spans: { start: number; end: number }[]): number {
  return longestChain(spans).length
}

/** The operations of that chain, first to last: what a chain's number is made of. */
export function longestChain<S extends { start: number; end: number }>(spans: S[]): S[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start)
  const chain = new Map<S, S[]>()
  for (const span of sorted) {
    const longest = sorted
      .filter((p) => p.end <= span.start)
      .reduce<S[]>((best, p) => ((chain.get(p) ?? []).length > best.length ? chain.get(p)! : best), [])
    chain.set(span, [...longest, span])
  }
  return [...chain.values()].reduce<S[]>((best, c) => (c.length > best.length ? c : best), [])
}

/**
 * Waves of database work, deterministically: every Prisma operation is held for
 * `lagMs` before it runs, so operations started together overlap (one wave) and
 * operations that wait on one another are at least `lagMs` apart (a wave each).
 * Installed on `globalThis.prisma` until `stop()`; the previous client is restored.
 */
export function waveCounter(lagMs = 40) {
  const previous = globalThis.prisma
  const base = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) })
  const spans: { start: number; end: number; op: string }[] = []
  globalThis.prisma = base.$extends({
    query: {
      async $allOperations({ model, operation, args, query }: { model?: string; operation: string; args: unknown; query: (a: unknown) => Promise<unknown> }) {
        if (model === "product_events" && operation === "createMany") return query(args)
        // Infinity until it settles: an op still running precedes nothing.
        const span = { start: performance.now(), end: Infinity, op: model ? `${model}.${operation}` : operation }
        spans.push(span)
        await new Promise((r) => setTimeout(r, lagMs))
        try {
          return await query(args)
        } finally {
          span.end = performance.now()
        }
      },
    },
  }) as unknown as PrismaClient
  return {
    async during<T>(fn: () => Promise<T>): Promise<{ result: T; waves: number }> {
      // Production's timer keeps the blocklist warm; a cold one adds its User read to the first request's
      // chain, so a test run alone (`-t`) read one more wave than the same test in its file. Loaded fresh here
      // (fetchedAt 0 is awaited), so no refresh starts inside the measured request either.
      const blocklist = (globalThis as typeof globalThis & { __blendnBlocklist: { fetchedAt: number } }).__blendnBlocklist
      blocklist.fetchedAt = 0
      await recentlyBlocked("", 0)
      expect(blocklist.fetchedAt).toBeGreaterThan(0) // a failed load is swallowed, and would read as one more wave
      spans.length = 0
      const result = await fn()
      expect(spans.length).toBeGreaterThan(0)
      // Both measures and the chain itself, in the log of every run: a budget is read against what it counts.
      const chain = longestChain(spans)
      process.stdout.write(
        `[waves] ${expect.getState().currentTestName}: chain ${chain.length}, levels ${levelsOf(spans)}: ${chain.map((x) => x.op).join(" → ")}\n`
      )
      return { result, waves: chain.length }
    },
    async stop() {
      globalThis.prisma = previous
      await base.$disconnect()
    },
  }
}

/** Every `$queryRaw` that `run` issued, as its SQL text and the values bound to it (arrays flattened). */
export async function rawStatementsOf(run: () => Promise<unknown>) {
  void appDb.$connect // lib/db makes its client on first touch; the spy goes on that client
  const client = globalThis.prisma!
  const spy = jest.spyOn(client, "$queryRaw")
  try {
    await run()
    return spy.mock.calls.map(([strings, ...values]) => ({
      sql: Array.isArray(strings) ? (strings as readonly string[]).join("?") : String(strings),
      values: values.flatMap((v) => (Array.isArray(v) ? v : [v])),
    }))
  } finally {
    spy.mockRestore()
  }
}
